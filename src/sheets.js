// Bridge to Google Sheets + Gmail through a Google Apps Script web app
// (apps-script/Code.gs). No service-account JSON or SMTP needed.
import { config, employeeById } from './config.js';
import { db, save, emit } from './db.js';

export const LEDGER_HEADERS = [
  'Task ID', 'Timestamp', 'Assigned By', 'Agent Name', 'Task Description', 'Priority', 'Status',
  'Output / Result Link', 'Completion Time',
  'Title', 'Deadline', 'Started At', 'Blocked Reason', 'Agent ID', 'Parent Task', 'Output Summary',
];

export const bridgeEnabled = () => Boolean(config.bridgeUrl);
export const bridgeState = { ok: null, lastError: null, lastSync: null, pending: 0 };

export function taskLink(task) {
  return `${config.publicUrl || ''}/output/${task.id}`;
}

export function taskToRow(t) {
  return [
    t.id, t.createdAt, t.assignedBy, employeeById[t.agentId]?.name + ' — ' + employeeById[t.agentId]?.title,
    `${t.title}: ${t.description}`.slice(0, 2000), t.priority, t.status,
    t.status === 'Completed' ? taskLink(t) : '', t.completedAt || '',
    t.title, t.deadline || '', t.startedAt || '', t.blockedReason || '', t.agentId, t.parentId || '',
    (t.output || '').replace(/\s+/g, ' ').slice(0, 1500),
  ];
}

async function call(action, payload) {
  const res = await fetch(config.bridgeUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // Apps Script friendly (no CORS preflight)
    body: JSON.stringify({ token: config.bridgeToken, action, ...payload }),
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`Bridge returned non-JSON (${res.status}): ${text.slice(0, 200)}`); }
  if (!data.ok) throw new Error(data.error || 'Bridge error');
  return data;
}

// Serialised queue so rows are written in order and Apps Script quotas are respected.
let chain = Promise.resolve();
function enqueue(action, payload) {
  if (!bridgeEnabled()) return Promise.resolve({ skipped: true });
  bridgeState.pending++;
  const p = chain.then(async () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await call(action, payload);
        Object.assign(bridgeState, { ok: true, lastError: null, lastSync: new Date().toISOString() });
        return r;
      } catch (e) {
        bridgeState.lastError = `${action}: ${e.message}`;
        if (attempt === 3) { bridgeState.ok = false; console.error('[sheets]', bridgeState.lastError); emit('bridge', bridgeState); return { error: e.message }; }
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }).finally(() => { bridgeState.pending--; });
  chain = p.catch(() => {});
  return p;
}

export const sheets = {
  upsertTask: (t) => enqueue('upsertTask', { sheet: 'Ledger', headers: LEDGER_HEADERS, key: t.id, row: taskToRow(t) }),
  appendLead: (l) => enqueue('append', { sheet: 'Leads', headers: ['Lead ID', 'Created', 'Company', 'Contact Role', 'Country', 'Industry', 'Source', 'Score', 'Status', 'Client', 'Task ID', 'Website'],
    row: [l.id, l.createdAt, l.company, l.contactRole, l.country, l.industry, l.source, l.score, l.status, l.client, l.taskId, l.website || ''] }),
  appendPost: (p) => enqueue('append', { sheet: 'Posts', headers: ['Post ID', 'Published', 'Platform', 'Title', 'Link', 'Client', 'Task ID'],
    row: [p.id, p.publishedAt, p.platform, p.title, p.link, p.client, p.taskId] }),
  appendChat: (m) => enqueue('append', { sheet: 'Chat', headers: ['Msg ID', 'Time', 'Thread', 'From', 'Text'],
    row: [m.id, m.at, m.thread, m.role, m.text.slice(0, 4000)] }),
  sendEmail: (to, subject, html) => enqueue('sendEmail', { to, subject, html }),
  ping: () => (bridgeEnabled() ? call('ping', {}) : Promise.resolve({ ok: false, skipped: true })),
};

// Re-hydrate the local DB from the Sheet (used after a container restart on free hosting).
export async function hydrateFromSheet() {
  if (!bridgeEnabled() || db.tasks.length) return false;
  try {
    const data = await call('dump', {});
    const ledger = data.sheets?.Ledger || [];
    for (const r of ledger) {
      if (!r['Task ID']) continue;
      db.tasks.push({
        id: r['Task ID'], createdAt: r['Timestamp'], assignedBy: r['Assigned By'], agentId: r['Agent ID'],
        title: r['Title'], description: String(r['Task Description'] || '').replace(`${r['Title']}: `, ''),
        priority: r['Priority'], status: r['Status'], deadline: r['Deadline'] || null,
        startedAt: r['Started At'] || null, completedAt: r['Completion Time'] || null,
        blockedReason: r['Blocked Reason'] || null, parentId: r['Parent Task'] || null,
        output: r['Output Summary'] || '', events: [],
      });
    }
    for (const r of data.sheets?.Leads || []) {
      if (!r['Lead ID']) continue;
      db.leads.push({ id: r['Lead ID'], createdAt: r['Created'], company: r['Company'], contactRole: r['Contact Role'], country: r['Country'],
        industry: r['Industry'], source: r['Source'], score: Number(r['Score']) || 0, status: r['Status'], client: r['Client'], taskId: r['Task ID'], website: r['Website'] });
    }
    for (const r of data.sheets?.Posts || []) {
      if (!r['Post ID']) continue;
      db.posts.push({ id: r['Post ID'], publishedAt: r['Published'], platform: r['Platform'], title: r['Title'], link: r['Link'], client: r['Client'], taskId: r['Task ID'], body: '' });
    }
    for (const r of data.sheets?.Chat || []) {
      if (!r['Msg ID']) continue;
      db.chats.push({ id: r['Msg ID'], at: r['Time'], thread: r['Thread'], role: r['From'], text: r['Text'] });
    }
    const maxSeq = (arr) => arr.reduce((m, x) => Math.max(m, Number(String(x.id).split('-')[1]) || 0), 0);
    db.seq = { task: maxSeq(db.tasks), lead: maxSeq(db.leads), post: maxSeq(db.posts), msg: maxSeq(db.chats) };
    // Anything that was mid-flight when the container died goes back to the queue.
    for (const t of db.tasks) if (t.status === 'In Progress') t.status = 'Queued';
    save();
    console.log(`[sheets] hydrated ${db.tasks.length} tasks, ${db.leads.length} leads, ${db.posts.length} posts from Google Sheet`);
    return true;
  } catch (e) {
    console.error('[sheets] hydrate failed:', e.message);
    return false;
  }
}
