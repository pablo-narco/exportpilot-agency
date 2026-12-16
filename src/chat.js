// Boss ↔ PM / employee chat. Answers are always computed from the live store
// (the same data that is mirrored to the Google Sheet ledger).
import { db, save, nextId, emit } from './db.js';
import { agency, employees, employeeById, findEmployee, dayKey, clients } from './config.js';
import { agencyStats, agentReport } from './reports.js';
import { createTask, filterTasks, getTask, setStatus } from './tasks.js';
import { sheets } from './sheets.js';
import { llmEnabled, toolChat } from './llm.js';

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const name = (id) => employeeById[id]?.name || id;
const addDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return dayKey(d); };

export function history(thread) {
  return db.chats.filter((m) => m.thread === thread);
}

function store(thread, role, text, meta = {}) {
  const msg = { id: nextId('msg', 'M'), at: new Date().toISOString(), thread, role, text, ...meta };
  db.chats.push(msg); save(); sheets.appendChat(msg); emit('chat', msg);
  return msg;
}

// Every emailed report leaves a line in the PM chat, so the count survives a restart (the chat is saved in the Sheet).
export const REPORT_MARK = '📧 Daily report emailed: ';
export function logReport(subject) { store('pm', 'pm', REPORT_MARK + subject); }

// ------------------------------------------------------------------ data tools (shared by both engines)
const tools = {
  get_agency_stats: () => { const s = agencyStats(); delete s.series; return s; },
  list_tasks: ({ agent_id, status, priority, date, limit = 50 }) =>
    filterTasks({ agentId: agent_id, status, priority, date: date === 'today' ? dayKey() : date }).slice(0, limit)
      .map((t) => ({ id: t.id, agent: name(t.agentId), agent_id: t.agentId, title: t.title, status: t.status, priority: t.priority, deadline: t.deadline, assignedBy: t.assignedBy, createdAt: t.createdAt, completedAt: t.completedAt, blockedReason: t.blockedReason })),
  get_task: ({ task_id }) => { const t = getTask(task_id); if (!t) throw new Error('No such task'); return { ...t, agent: name(t.agentId), events: undefined }; },
  list_leads: ({ date = 'today', country }) => db.leads.filter((l) => (date === 'all' || dayKey(new Date(l.createdAt)) === (date === 'today' ? dayKey() : date)) && (!country || l.country === country)),
  list_posts: ({ date = 'today' }) => db.posts.filter((p) => date === 'all' || dayKey(new Date(p.publishedAt)) === (date === 'today' ? dayKey() : date)).map(({ body, ...p }) => p),
  get_employee_report: ({ agent_id }) => agentReport(agent_id),
  create_task: ({ agent_id, title, description = '', priority = 'Medium', deadline = null }) => {
    const t = createTask({ agentId: agent_id, title, description, priority, deadline, assignedBy: 'Boss (chat)' });
    return { created: t.id, agent: name(t.agentId), status: t.status, deadline: t.deadline };
  },
  unblock_task: ({ task_id, additional_info }) => {
    const t = getTask(task_id); if (!t) throw new Error('No such task');
    t.description = `${t.description}\n\nBoss update: ${additional_info}`.trim();
    setStatus(t, 'Queued', { note: 'Unblocked by Boss with new info' });
    return { requeued: t.id, agent: name(t.agentId) };
  },
};

const toolDefs = [
  { name: 'get_agency_stats', description: 'Live agency totals (all/queued/in progress/blocked/completed), today and this-week counts, leads/posts today, and per-employee reports with KPIs and completedWeek.', input_schema: { type: 'object', properties: {} } },
  { name: 'list_tasks', description: 'List tasks from the ledger, newest first. Filter by agent_id, status (Queued | In Progress | Blocked | Completed), priority, date (YYYY-MM-DD or "today", matches creation date).', input_schema: { type: 'object', properties: { agent_id: { type: 'string', enum: employees.map((e) => e.id) }, status: { type: 'string', enum: ['Queued', 'In Progress', 'Blocked', 'Completed'] }, priority: { type: 'string', enum: ['Urgent', 'High', 'Medium', 'Low'] }, date: { type: 'string' }, limit: { type: 'number' } } } },
  { name: 'get_task', description: 'Full details and output of one task by id (e.g. T-0007).', input_schema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] } },
  { name: 'list_leads', description: 'Buyer leads produced by the Lead Hunter. date: "today" (default), "all" or YYYY-MM-DD.', input_schema: { type: 'object', properties: { date: { type: 'string' }, country: { type: 'string' } } } },
  { name: 'list_posts', description: 'Posts published by the Content Writer. date: "today" (default), "all" or YYYY-MM-DD.', input_schema: { type: 'object', properties: { date: { type: 'string' } } } },
  { name: 'get_employee_report', description: 'Report for one employee: status, current task, completed, pending, avg completion time, KPIs.', input_schema: { type: 'object', properties: { agent_id: { type: 'string', enum: employees.map((e) => e.id) } }, required: ['agent_id'] } },
  { name: 'create_task', description: 'Create and assign a new task to an employee. It goes into the ledger and the employee starts working automatically.', input_schema: { type: 'object', properties: { agent_id: { type: 'string', enum: employees.map((e) => e.id) }, title: { type: 'string' }, description: { type: 'string' }, priority: { type: 'string', enum: ['Urgent', 'High', 'Medium', 'Low'] }, deadline: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['agent_id', 'title', 'description', 'priority', 'deadline'] } },
  { name: 'unblock_task', description: 'Give a blocked task the missing information and send it back to the queue.', input_schema: { type: 'object', properties: { task_id: { type: 'string' }, additional_info: { type: 'string' } }, required: ['task_id', 'additional_info'] } },
];

// ------------------------------------------------------------------ deterministic engine
function parseDeadline(t) {
  if (/day after tomorrow|послезавтра/i.test(t)) return addDays(2);
  if (/tomorrow|завтра/i.test(t)) return addDays(1);
  if (/today|сегодня/i.test(t)) return addDays(0);
  const n = t.match(/in (\d+) days?/i); if (n) return addDays(Number(n[1]));
  if (/next week/i.test(t)) return addDays(7);
  const d = t.match(/\d{4}-\d{2}-\d{2}/); return d ? d[0] : addDays(3);
}
const parsePriority = (t) => (/urgent|asap|срочно/i.test(t) ? 'Urgent' : /high priority|important|high/i.test(t) ? 'High' : /low priority|\blow\b/i.test(t) ? 'Low' : 'Medium');

function tryCreate(text, thread) {
  if (!/\b(assign|create|give|delegate|add)\b.*\btask\b|^(assign|delegate)\b|поручи|назначь|создай задач/i.test(text)) return null;
  let target = null; let body = text;
  const m = text.match(/\bto (?:the |our )?([a-z ]+?)(?:\s*[:\-–—,]|\s+to\s|$)/i);
  if (m) target = findEmployee(m[1]);
  if (!target && thread !== 'pm') target = employeeById[thread];
  if (!target) target = findEmployee(text.split(':')[0]);
  if (!target) return 'Who should do it? Please name the employee, e.g. "Assign a task to the Content Writer: …".';
  const colon = text.indexOf(':');
  if (colon > -1) body = text.slice(colon + 1).trim();
  const title = body.replace(/[,.]?\s*(due|by|deadline)\s.*$/i, '').replace(/\.$/, '').trim();
  const t = createTask({ agentId: target.id, title: title[0].toUpperCase() + title.slice(1), description: body, priority: parsePriority(text), deadline: parseDeadline(text), assignedBy: 'Boss (chat)' });
  return `✅ Done. Created **${t.id}** and assigned it to **${target.name}** (${target.title}).\n- Title: ${t.title}\n- Priority: ${t.priority} · Deadline: ${t.deadline}\n- Status: ${t.status} — it is logged in the Google Sheet ledger and ${target.name.split(' ')[0]} will pick it up automatically. Watch it move on the Live Task Board.`;
}

function ruleAnswer(text, thread) {
  const t = text.toLowerCase();
  const s = agencyStats();
  const created = tryCreate(text, thread);
  if (created) return created;

  // Employee threads: answer about that employee's own work.
  if (thread !== 'pm') {
    const r = agentReport(thread);
    const mine = filterTasks({ agentId: thread });
    const last = mine.filter((x) => x.status === 'Completed').slice(0, 3);
    const blocked = mine.filter((x) => x.status === 'Blocked');
    return `Hi Boss, ${r.name} here (${r.title}).\n- Right now I am **${r.status}**${r.currentTask ? ` on ${r.currentTask.id} “${r.currentTask.title}”` : ''}.\n- Completed: **${r.completed}** (today ${r.todayOutput}, this week ${r.completedWeek}) · Pending: ${r.pending} · Blocked: ${r.blocked}\n- Avg completion time: ${r.avgCompletionMin} min\n- KPIs: ${Object.entries(r.kpis).map(([k, v]) => `${k} **${v}**`).join(' · ')}\n` +
      (last.length ? `\nLatest deliverables:\n${last.map((x) => `- ${x.id} ${x.title} (${fmtTime(x.completedAt)})`).join('\n')}` : '') +
      (blocked.length ? `\n\n⛔ I'm blocked on:\n${blocked.map((x) => `- ${x.id} ${x.title} — ${x.blockedReason}`).join('\n')}` : '');
  }

  const unb = text.match(/unblock\s+(T-\d+)\s*[:\-]?\s*(.*)/i);
  if (unb) { const r = tools.unblock_task({ task_id: unb[1].toUpperCase(), additional_info: unb[2] || 'Boss approved' }); return `🔓 ${r.requeued} is back in ${r.agent}'s queue with your note.`; }
  if (/block|stuck|заблок/.test(t)) {
    const b = filterTasks({ status: 'Blocked' });
    if (!b.length) return 'No tasks are blocked right now. 🎉';
    return `There ${b.length === 1 ? 'is **1 blocked task**' : `are **${b.length} blocked tasks**`}:\n${b.map((x) => `- **${x.id}** · ${name(x.agentId)} · “${x.title}”\n  ↳ Why: ${x.blockedReason}`).join('\n')}\n\nYou can unblock one from the task card (add the missing info) or tell me, e.g. “unblock T-0005: cost is $1.20/kg”.`;
  }
  if (/lead|sales|лид|продаж/.test(t)) {
    const leads = tools.list_leads({ date: 'today' });
    const r = agentReport('leads');
    return `**Sales team status** — ${r.name} (${r.title}) is **${r.status}**${r.currentTask ? ` on ${r.currentTask.id} “${r.currentTask.title}”` : ''}. Completed ${r.completed} tasks, ${r.pending} pending, ${r.blocked} blocked. Outreach (${name('outreach')}) has ${agentReport('outreach').completed} sequences done.\n\n**Leads generated today: ${leads.length}** (total ${db.leads.length}).\n` +
      (leads.length ? `\n| Company | Contact | Country | Source | Score | Status |\n|---|---|---|---|---|---|\n${leads.map((l) => `| ${l.company} | ${l.contactRole} | ${l.country} | ${l.source} | ${l.score} | ${l.status} |`).join('\n')}` : '\nNo leads yet today.');
  }
  if (/post|publish|пост|публик/.test(t)) {
    const posts = tools.list_posts({ date: 'today' });
    const plat = {}; posts.forEach((p) => { plat[p.platform] = (plat[p.platform] || 0) + 1; });
    return `**${posts.length} post${posts.length === 1 ? '' : 's'} published today**${posts.length ? ` for ${Object.entries(plat).map(([k, v]) => `${k} (${v})`).join(', ')}. They are live on our Content Hub, with a share button for the social network` : ''}.\n` +
      posts.map((p) => `- ${fmtTime(p.publishedAt)} · **${p.platform}** · [${p.title}](${p.link})`).join('\n');
  }
  if (/most|top|best|больше всего|лучш/.test(t)) {
    const rank = Object.values(s.perAgent).sort((a, b) => b.completedWeek - a.completedWeek);
    const best = rank[0];
    return best.completedWeek ? `🏆 **${best.name}** (${best.title}) completed the most tasks this week: **${best.completedWeek}**.\n\nRanking (last 7 days):\n${rank.map((a, i) => `${i + 1}. ${a.name} — ${a.completedWeek}`).join('\n')}` : 'No tasks have been completed this week yet.';
  }
  if (/running|in progress|currently|active|сейчас|выполня|how many (projects|tasks)|сколько задач/.test(t)) {
    const run = filterTasks({ status: 'In Progress' });
    return `**${run.length} task${run.length === 1 ? ' is' : 's are'} running right now** (In Progress), plus ${s.totals.queued} queued, ${s.totals.blocked} blocked and ${s.totals.completed} completed — ${s.totals.all} in the ledger.\n` +
      run.map((x) => `- **${x.id}** · ${name(x.agentId)} · ${x.title} (started ${fmtTime(x.startedAt)})`).join('\n');
  }
  const who = findEmployee(t.replace(/\b(what|is|the|doing|status|of|how)\b/g, ' '));
  if (who && /doing|status|working|report|делает/.test(t)) return ruleAnswer(text, who.id).replace(`Hi Boss, ${who.name} here`, `${who.name}`);
  return `Here is the live picture, Boss:\n- Tasks: **${s.totals.all}** total · ${s.totals.inProgress} running · ${s.totals.queued} queued · ${s.totals.blocked} blocked · ${s.totals.completed} completed\n- Today: ${s.today.completed} completed · ${s.today.leads} leads · ${s.today.posts} posts\n- Avg completion time: ${s.avgCompletionMin} min\n\nAsk me things like “Which tasks are blocked and why?”, “How many leads were generated today?”, or “Assign a task to the Lead Hunter: find 8 distributors in Poland, due tomorrow”.`;
}

// ------------------------------------------------------------------ LLM engine
async function llmAnswer(text, thread) {
  const emp = employeeById[thread];
  const system = `You are ${emp.name}, ${emp.title} at ${agency.name} (${agency.type}). ${agency.tagline}
You are chatting with the Boss inside the Boss Command Center.
RULES:
- Answer ONLY from data returned by your tools (the live ledger). Never invent tasks, numbers, leads or posts. If the data is empty, say so.
- Always call tools before answering a question about tasks, leads, posts, status or KPIs.
- When the Boss asks to assign/create a task, call create_task (pick the right employee; default priority Medium; resolve relative deadlines: today=${dayKey()}, tomorrow=${addDays(1)}). Confirm the new task id.
- Be concise and scannable: short bullets or a small markdown table; include task ids.
${thread === 'pm' ? 'You manage the whole team: ' + employees.filter((e) => !e.isManager).map((e) => `${e.id}=${e.name} (${e.title})`).join('; ') : `You only speak about your own work (agent_id "${thread}") unless asked otherwise.`}
Clients: ${clients.map((c) => `${c.name} (${c.product})`).join('; ')}.`;
  const past = history(thread).slice(-12).map((m) => ({ role: m.role === 'boss' ? 'user' : 'assistant', content: m.text }));
  // Ensure alternation starts with user
  while (past.length && past[0].role !== 'user') past.shift();
  const msgs = [];
  for (const m of past) { if (msgs.length && msgs[msgs.length - 1].role === m.role) msgs[msgs.length - 1].content += '\n' + m.content; else msgs.push({ ...m }); }
  if (msgs.length && msgs[msgs.length - 1].role === 'user') msgs.pop(); // current message is added below
  msgs.push({ role: 'user', content: text });
  return toolChat({ system, messages: msgs, tools: toolDefs, runTool: (n, input) => { if (!tools[n]) throw new Error('Unknown tool'); return tools[n](input); } });
}

export async function chat(thread, text) {
  if (!employeeById[thread]) throw new Error('Unknown chat thread');
  store(thread, 'boss', text);
  let answer; let engine = 'rules';
  if (llmEnabled()) {
    try { answer = await llmAnswer(text, thread); engine = 'claude'; }
    catch (e) { console.error('[chat] LLM failed, falling back:', e.message); }
  }
  if (!answer) answer = ruleAnswer(text, thread);
  return store(thread, thread, answer, { engine });
}
