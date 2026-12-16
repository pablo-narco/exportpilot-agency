// All numbers shown in the dashboard, the chat and the daily email come from here,
// computed live from the same task/lead/post store that is mirrored to the Google Sheet.
import { db } from './db.js';
import { agency, employees, employeeById, dayKey, config } from './config.js';

const day = (iso) => (iso ? dayKey(new Date(iso)) : null);
const weekStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - 6); return d; };
const inWeek = (iso) => iso && new Date(iso) >= weekStart();
const mins = (t) => (t.completedAt && (t.startedAt || t.createdAt) ? (new Date(t.completedAt) - new Date(t.startedAt || t.createdAt)) / 60000 : null);
const avg = (arr) => (arr.length ? +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2) : 0);

export function agentReport(id, { date = dayKey() } = {}) {
  const e = employeeById[id];
  const tasks = db.tasks.filter((t) => t.agentId === id);
  const completed = tasks.filter((t) => t.status === 'Completed');
  const current = tasks.find((t) => t.status === 'In Progress');
  const todayOut = completed.filter((t) => day(t.completedAt) === date);
  const kpis = {};
  if (id === 'leads') { kpis['Leads today'] = db.leads.filter((l) => day(l.createdAt) === date).length; kpis['Leads total'] = db.leads.length; kpis['Avg lead score'] = avg(db.leads.map((l) => l.score)); }
  if (id === 'content') { kpis['Posts today'] = db.posts.filter((p) => day(p.publishedAt) === date).length; kpis['Posts total'] = db.posts.length; kpis['Platforms'] = [...new Set(db.posts.map((p) => p.platform))].join(', ') || '—'; }
  if (id === 'pm') { kpis['Tasks delegated'] = db.tasks.filter((t) => t.parentId).length; kpis['Boss tasks received'] = db.tasks.filter((t) => t.assignedBy === 'Boss' || t.assignedBy === 'Boss (chat)').length; kpis['Daily reports sent'] = db.chats.filter((m) => m.role === 'pm' && m.text.startsWith('📧 Daily report emailed')).length; }
  if (id === 'researcher') kpis['Market reports'] = completed.length;
  if (id === 'outreach') kpis['Sequences created'] = completed.length;
  if (id === 'compliance') kpis['Compliance packs'] = completed.length;
  if (id === 'pricing') kpis['Quotes produced'] = completed.length;
  if (id === 'analyst') kpis['KPI reports'] = completed.length;
  kpis['On-time rate'] = (() => {
    const withDl = completed.filter((t) => t.deadline);
    if (!withDl.length) return '—';
    const ok = withDl.filter((t) => day(t.completedAt) <= t.deadline).length;
    return Math.round((ok / withDl.length) * 100) + '%';
  })();
  return {
    id, name: e.name, title: e.title, emoji: e.emoji,
    status: current ? 'active' : 'idle',
    currentTask: current ? { id: current.id, title: current.title } : null,
    completed: completed.length,
    pending: tasks.filter((t) => t.status === 'Queued' || t.status === 'In Progress').length,
    blocked: tasks.filter((t) => t.status === 'Blocked').length,
    todayOutput: todayOut.length,
    completedWeek: completed.filter((t) => inWeek(t.completedAt)).length,
    avgCompletionMin: avg(completed.map(mins).filter((x) => x !== null)),
    kpis,
  };
}

export function agencyStats() {
  const today = dayKey();
  const by = (s) => db.tasks.filter((t) => t.status === s).length;
  const perAgent = Object.fromEntries(employees.map((e) => [e.id, agentReport(e.id)]));
  // 7-day series for charts
  const series = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i); const k = dayKey(d);
    series.push({ day: k, completed: db.tasks.filter((t) => day(t.completedAt) === k).length, created: db.tasks.filter((t) => day(t.createdAt) === k).length,
      leads: db.leads.filter((l) => day(l.createdAt) === k).length, posts: db.posts.filter((p) => day(p.publishedAt) === k).length });
  }
  return {
    generatedAt: new Date().toISOString(), date: today,
    totals: { all: db.tasks.length, queued: by('Queued'), inProgress: by('In Progress'), blocked: by('Blocked'), completed: by('Completed') },
    today: {
      created: db.tasks.filter((t) => day(t.createdAt) === today).length,
      completed: db.tasks.filter((t) => day(t.completedAt) === today).length,
      leads: db.leads.filter((l) => day(l.createdAt) === today).length,
      posts: db.posts.filter((p) => day(p.publishedAt) === today).length,
    },
    week: {
      completed: db.tasks.filter((t) => inWeek(t.completedAt)).length,
      leads: db.leads.filter((l) => inWeek(l.createdAt)).length,
      posts: db.posts.filter((p) => inWeek(p.publishedAt)).length,
    },
    avgCompletionMin: avg(db.tasks.map(mins).filter((x) => x !== null)),
    perAgent, series,
  };
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function dailyEmail() {
  const s = agencyStats();
  const list = (status, limit = 15) => db.tasks.filter((t) => t.status === status).slice(-limit).reverse();
  const doneToday = db.tasks.filter((t) => t.status === 'Completed' && day(t.completedAt) === s.date);
  const row = (t, extra = '') => `<tr><td style="padding:4px 8px;font-family:monospace">${t.id}</td><td style="padding:4px 8px">${esc(employeeById[t.agentId].name)}</td><td style="padding:4px 8px">${esc(t.title)}</td><td style="padding:4px 8px;color:#666">${esc(extra)}</td></tr>`;
  const table = (rows) => rows.length ? `<table style="border-collapse:collapse;font-size:13px;width:100%">${rows.join('')}</table>` : '<p style="color:#888;margin:4px 0">None</p>';
  const leadsToday = db.leads.filter((l) => day(l.createdAt) === s.date);
  const postsToday = db.posts.filter((p) => day(p.publishedAt) === s.date);
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:720px;color:#1d2a2b">
  <h2 style="margin:0 0 4px;color:#0f3d3e">🧭 ${esc(agency.name)} — Daily Status · ${s.date}</h2>
  <p style="margin:0 0 16px;color:#555">Sent by ${esc(employeeById.pm.name)}, Project Manager. Live data from the ledger.</p>
  <table style="border-collapse:collapse;margin-bottom:16px"><tr>
   ${[['Completed today', s.today.completed], ['In progress', s.totals.inProgress], ['Queued', s.totals.queued], ['Blocked', s.totals.blocked], ['Leads today', s.today.leads], ['Posts today', s.today.posts]]
    .map(([k, v]) => `<td style="padding:8px 14px;background:#eef5f4;border:2px solid #fff;text-align:center"><div style="font-size:22px;font-weight:700">${v}</div><div style="font-size:11px;color:#555">${k}</div></td>`).join('')}
  </tr></table>
  <h3 style="color:#1a7f37">✅ Completed today (${doneToday.length})</h3>${table(doneToday.map((t) => row(t, t.summary || '')))}
  <h3 style="color:#9a6700">⏳ In progress</h3>${table(list('In Progress').map((t) => row(t, 'since ' + new Date(t.startedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }))))}
  <h3 style="color:#cf222e">⛔ Blocked</h3>${table(list('Blocked').map((t) => row(t, t.blockedReason)))}
  <h3>🎯 Leads today (${leadsToday.length})</h3>${table(leadsToday.slice(0, 20).map((l) => `<tr><td style="padding:4px 8px">${esc(l.company)}</td><td style="padding:4px 8px">${esc(l.country)}</td><td style="padding:4px 8px">${esc(l.source)}</td><td style="padding:4px 8px">${l.score}</td></tr>`))}
  <h3>✍️ Posts today (${postsToday.length})</h3>${table(postsToday.map((p) => `<tr><td style="padding:4px 8px">${esc(p.platform)}</td><td style="padding:4px 8px"><a href="${esc(p.link)}">${esc(p.title)}</a></td><td style="padding:4px 8px">${new Date(p.publishedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</td></tr>`))}
  <h3>📊 KPIs per employee</h3>
  <table style="border-collapse:collapse;font-size:13px;width:100%"><tr style="background:#0f3d3e;color:#fff"><th style="padding:6px;text-align:left">Employee</th><th>Done</th><th>Today</th><th>Pending</th><th>Blocked</th><th>Avg min</th><th style="text-align:left">KPIs</th></tr>
  ${Object.values(s.perAgent).map((a) => `<tr style="border-bottom:1px solid #e5e5e5"><td style="padding:4px 6px">${a.emoji} ${esc(a.name)}<br><small style="color:#777">${esc(a.title)}</small></td><td align="center">${a.completed}</td><td align="center">${a.todayOutput}</td><td align="center">${a.pending}</td><td align="center">${a.blocked}</td><td align="center">${a.avgCompletionMin}</td><td style="font-size:12px">${Object.entries(a.kpis).map(([k, v]) => `${esc(k)}: <b>${esc(v)}</b>`).join(' · ')}</td></tr>`).join('')}
  </table>
  <p style="margin-top:18px"><a href="${esc(config.publicUrl)}" style="background:#0f3d3e;color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none">Open Boss Command Center</a></p>
</div>`;
  return { subject: `${agency.name} daily status ${s.date}: ${s.today.completed} done, ${s.totals.blocked} blocked, ${s.today.leads} leads`, html };
}

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
export function tasksCsv(tasks = db.tasks) {
  const head = ['Task ID', 'Timestamp', 'Assigned By', 'Agent Name', 'Title', 'Task Description', 'Priority', 'Status', 'Deadline', 'Started At', 'Completion Time', 'Blocked Reason', 'Output Link'];
  const rows = tasks.map((t) => [t.id, t.createdAt, t.assignedBy, employeeById[t.agentId]?.name, t.title, t.description, t.priority, t.status, t.deadline, t.startedAt, t.completedAt, t.blockedReason, `${config.publicUrl}/output/${t.id}`]);
  return [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
}
export function reportCsv(period = 'daily') {
  const s = agencyStats();
  const rows = [['Agency', agency.name], ['Period', period], ['Generated', s.generatedAt], [],
    ['Metric', 'Value'], ['Tasks total', s.totals.all], ['Completed', s.totals.completed], ['In progress', s.totals.inProgress], ['Queued', s.totals.queued], ['Blocked', s.totals.blocked],
    [period === 'weekly' ? 'Completed this week' : 'Completed today', period === 'weekly' ? s.week.completed : s.today.completed],
    [period === 'weekly' ? 'Leads this week' : 'Leads today', period === 'weekly' ? s.week.leads : s.today.leads],
    [period === 'weekly' ? 'Posts this week' : 'Posts today', period === 'weekly' ? s.week.posts : s.today.posts], ['Avg completion (min)', s.avgCompletionMin], [],
    ['Employee', 'Title', 'Completed', 'Completed this week', 'Today', 'Pending', 'Blocked', 'Avg completion (min)', 'KPIs'],
    ...Object.values(s.perAgent).map((a) => [a.name, a.title, a.completed, a.completedWeek, a.todayOutput, a.pending, a.blocked, a.avgCompletionMin, Object.entries(a.kpis).map(([k, v]) => `${k}: ${v}`).join('; ')])];
  return rows.map((r) => r.map(csvCell).join(',')).join('\n');
}
