// Boss Command Center front-end (vanilla JS, no build step).
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const md = (s) => DOMPurify.sanitize(marked.parse(String(s || '')));
const fmt = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const today = () => new Date().toLocaleDateString('en-CA');
const STATUS = ['Queued', 'In Progress', 'Blocked', 'Completed'];
const SCLASS = { Queued: 'q', 'In Progress': 'p', Blocked: 'b', Completed: 'c' };

async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  if (r.status === 401) { location.href = '/login'; throw new Error('login'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}
function toast(text, kind = '') {
  const el = document.createElement('div'); el.className = `toast ${kind}`; el.innerHTML = text;
  $('#toasts').append(el); setTimeout(() => el.remove(), 5000);
}

let B; // bootstrap data
let view = 'overview';
let thread = 'pm';
let period = 'daily';
const emp = (id) => B.employees.find((e) => e.id === id) || { name: id, emoji: '•', title: '' };

// ------------------------------------------------------------------ navigation
const TITLES = { overview: 'Team overview', assign: 'Assign a task', board: 'Live task board', reports: 'Reports', chat: 'Chat with your team', plan: 'Agency plan' };
function go(v) {
  view = v;
  $$('#nav [data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  $$('.view').forEach((s) => (s.hidden = s.id !== `v-${v}`));
  $('#title').textContent = TITLES[v];
  render();
}
$$('#nav [data-view]').forEach((b) => (b.onclick = () => go(b.dataset.view)));
$('#logout').onclick = async () => { await api('/api/logout', { method: 'POST' }); location.href = '/login'; };

function render() {
  ({ overview: renderOverview, assign: renderAssign, board: renderBoard, reports: renderReports, chat: renderChat, plan: renderPlan })[view]();
}

// ------------------------------------------------------------------ E) overview
function tile(label, value, cls = '') { return `<div class="tile ${cls}"><div class="v">${value}</div><div class="l">${label}</div></div>`; }
async function renderOverview() {
  const [cards, s] = await Promise.all([api('/api/overview'), api('/api/reports')]);
  $('#tiles').innerHTML = tile('Running now', s.totals.inProgress, 'p') + tile('Queued', s.totals.queued, 'q') + tile('Blocked', s.totals.blocked, 'b') +
    tile('Completed today', s.today.completed, 'c') + tile('Leads today', s.today.leads) + tile('Posts today', s.today.posts);
  $('#cards').innerHTML = cards.map((a) => `
    <article class="card ${a.status}" data-id="${a.id}">
      <div class="top"><span class="emoji">${a.emoji}</span><div><b>${esc(a.name)}</b><small>${esc(a.title)}</small></div>
        <span class="badge ${a.status}">${a.status === 'active' ? '● active' : 'idle'}</span></div>
      <div class="cur">${a.currentTask ? `<span class="muted">Working on</span> <a data-task="${a.currentTask.id}">${a.currentTask.id} · ${esc(a.currentTask.title)}</a>` : '<span class="muted">No task in progress</span>'}</div>
      <div class="stats"><div><b>${a.todayOutput}</b><small>today's output</small></div><div><b>${a.completed}</b><small>completed</small></div><div><b>${a.pending}</b><small>pending</small></div><div><b class="${a.blocked ? 'red' : ''}">${a.blocked}</b><small>blocked</small></div></div>
      <div class="kpis">${Object.entries(a.kpis).map(([k, v]) => `<span>${esc(k)}: <b>${esc(v)}</b></span>`).join('')}</div>
      <div class="actions"><button class="ghost sm" data-chat="${a.id}">💬 Chat</button><button class="ghost sm" data-assign="${a.id}">➕ Assign</button><button class="ghost sm" data-filter="${a.id}">📋 Tasks</button></div>
    </article>`).join('');
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-task]'); if (t) { e.preventDefault(); openTask(t.dataset.task); return; }
  const c = e.target.closest('[data-chat]'); if (c) { thread = c.dataset.chat; go('chat'); return; }
  const a = e.target.closest('[data-assign]'); if (a) { go('assign'); $('#agentSelect').value = a.dataset.assign; return; }
  const f = e.target.closest('[data-filter]'); if (f) { $('#fAgent').value = f.dataset.filter; go('board'); }
});

// ------------------------------------------------------------------ A) assign
function fillSelects() {
  const opts = B.employees.map((e) => `<option value="${e.id}">${e.emoji} ${esc(e.name)} — ${esc(e.title)}</option>`).join('');
  $('#agentSelect').innerHTML = opts;
  $('#fAgent').innerHTML = '<option value="">All employees</option>' + opts;
  const d = new Date(); d.setDate(d.getDate() + 1); $('#deadline').value = d.toLocaleDateString('en-CA');
}
$('#assignForm').onsubmit = async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  try {
    const t = await api('/api/tasks', { method: 'POST', body });
    toast(`✅ <b>${t.id}</b> assigned to ${esc(emp(t.agentId).name)}`, 'ok');
    e.target.title.value = ''; e.target.description.value = '';
    renderAssign();
  } catch (err) { toast('❌ ' + esc(err.message), 'err'); }
};
async function renderAssign() {
  const tasks = (await api('/api/tasks')).filter((t) => t.assignedBy.startsWith('Boss')).slice(0, 12);
  $('#recent').innerHTML = tasks.length ? tasks.map(taskRow).join('') : '<p class="muted">Nothing yet — assign your first task.</p>';
}
const taskRow = (t) => `<div class="trow" data-task="${t.id}"><span class="pill ${SCLASS[t.status]}">${t.status}</span><span class="mono">${t.id}</span><span class="grow">${esc(t.title)}</span><span class="muted">${emp(t.agentId).emoji} ${esc(emp(t.agentId).name.split(' ')[0])}</span></div>`;

// ------------------------------------------------------------------ B) board
['#fAgent', '#fStatus', '#fPriority', '#fDate'].forEach((s) => ($(s).onchange = renderBoard));
$('#fQ').oninput = () => { clearTimeout(window._q); window._q = setTimeout(renderBoard, 250); };
$('#fClear').onclick = () => { ['#fAgent', '#fStatus', '#fPriority', '#fDate', '#fQ'].forEach((s) => ($(s).value = '')); renderBoard(); };
async function renderBoard() {
  const q = new URLSearchParams({ agent: $('#fAgent').value, status: $('#fStatus').value, priority: $('#fPriority').value, date: $('#fDate').value, q: $('#fQ').value });
  const tasks = await api('/api/tasks?' + q);
  $('#kanban').innerHTML = STATUS.map((s) => {
    const col = tasks.filter((t) => t.status === s);
    return `<div class="col"><h4><span class="pill ${SCLASS[s]}">${s}</span><span class="muted">${col.length}</span></h4>${col.map((t) => `
      <div class="kcard ${SCLASS[t.status]}" data-task="${t.id}">
        <div class="kt"><span class="mono">${t.id}</span><span class="prio ${t.priority}">${t.priority}</span></div>
        <div class="kti">${esc(t.title)}</div>
        <div class="km">${emp(t.agentId).emoji} ${esc(emp(t.agentId).name)} · by ${esc(t.assignedBy)}</div>
        ${t.status === 'Blocked' ? `<div class="kb">⛔ ${esc(t.blockedReason)}</div>` : ''}
        <div class="km">${t.deadline ? `due ${t.deadline} · ` : ''}${fmt(t.completedAt || t.startedAt || t.createdAt)}</div>
      </div>`).join('') || '<p class="muted empty">—</p>'}</div>`;
  }).join('');
}
async function openTask(id) {
  const t = await api('/api/tasks/' + id);
  const e = emp(t.agentId);
  $('#modalBody').innerHTML = `
    <div class="mh"><span class="pill ${SCLASS[t.status]}">${t.status}</span><span class="mono">${t.id}</span><span class="prio ${t.priority}">${t.priority}</span></div>
    <h2>${esc(t.title)}</h2>
    <p class="muted">${e.emoji} ${esc(e.name)} — ${esc(e.title)} · assigned by ${esc(t.assignedBy)}${t.parentId ? ` · sub-task of <a data-task="${t.parentId}">${t.parentId}</a>` : ''}${t.engine ? ` · engine: ${esc(t.engine)}` : ''}</p>
    <div class="times"><div><small>Created</small>${fmt(t.createdAt)}</div><div><small>Started</small>${fmt(t.startedAt)}</div><div><small>Completed</small>${fmt(t.completedAt)}</div><div><small>Deadline</small>${t.deadline || '—'}</div></div>
    ${t.description ? `<h4>Description</h4><div class="desc">${esc(t.description).replace(/\n/g, '<br>')}</div>` : ''}
    ${t.status === 'Blocked' ? `<div class="blockbox">⛔ <b>Blocked:</b> ${esc(t.blockedReason)}<form id="unblock"><input name="note" placeholder="Add the missing info (e.g. unit cost $1.20/kg, target country Germany)" required><button class="primary">Unblock & re-queue</button></form></div>` : ''}
    ${t.subtasks.length ? `<h4>Sub-tasks</h4>${t.subtasks.map((s) => taskRow({ ...s, assignedBy: '' })).join('')}` : ''}
    <h4>Output ${t.status === 'Completed' ? `<a class="sm" href="/output/${t.id}" target="_blank">open ↗</a>` : ''}</h4>
    <div class="output md">${t.output ? md(t.output) : '<p class="muted">No output yet.</p>'}</div>
    ${t.posts.length ? `<h4>Published posts</h4>${t.posts.map((p) => `<div><a href="${esc(p.link)}" target="_blank">${esc(p.platform)} · ${esc(p.title)}</a></div>`).join('')}` : ''}
    <h4>Timeline</h4><ul class="timeline">${(t.events || []).map((ev) => `<li><span class="pill ${SCLASS[ev.status]}">${ev.status}</span> ${fmt(ev.at)} <span class="muted">${esc(ev.note || '')}</span></li>`).join('')}</ul>`;
  $('#modal').hidden = false;
  const f = $('#unblock');
  if (f) f.onsubmit = async (ev) => { ev.preventDefault(); await api('/api/tasks/' + id, { method: 'PATCH', body: { note: f.note.value, requeue: true } }); toast(`🔓 ${id} re-queued`, 'ok'); openTask(id); };
}
$('#modalClose').onclick = () => ($('#modal').hidden = true);
$('#modal').onclick = (e) => { if (e.target.id === 'modal') $('#modal').hidden = true; };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#modal').hidden = true; });

// ------------------------------------------------------------------ C) reports
const charts = {};
function chart(id, cfg) { charts[id]?.destroy(); charts[id] = new Chart($('#' + id), cfg); }
Chart.defaults.color = '#8fa9a6'; Chart.defaults.borderColor = '#20393b'; Chart.defaults.font.family = 'Segoe UI, system-ui';
$$('#period button').forEach((b) => (b.onclick = () => { period = b.dataset.p; $$('#period button').forEach((x) => x.classList.toggle('on', x === b)); $('#expReport').href = `/api/export/report.csv?period=${period}`; renderReports(); }));
$('#sendEmail').onclick = async () => {
  try { const r = await api('/api/email/send-now', { method: 'POST' }); toast('✉ Sent: ' + esc(r.subject), 'ok'); }
  catch (e) { toast('❌ ' + esc(e.message), 'err'); }
};
async function renderReports() {
  const [s, leads, posts] = await Promise.all([api('/api/reports'), api('/api/leads'), api('/api/posts')]);
  const w = period === 'weekly';
  const inP = (iso) => (w ? new Date(iso) >= new Date(Date.now() - 6 * 864e5 - new Date().getHours() * 36e5) : new Date(iso).toLocaleDateString('en-CA') === today());
  const L = leads.filter((l) => inP(l.createdAt)); const P = posts.filter((p) => inP(p.publishedAt));
  $('#rtiles').innerHTML = tile(w ? 'Completed (7 days)' : 'Completed today', w ? s.week.completed : s.today.completed, 'c') + tile('In progress', s.totals.inProgress, 'p') +
    tile('Blocked', s.totals.blocked, 'b') + tile(w ? 'Leads (7 days)' : 'Leads today', L.length) + tile(w ? 'Posts (7 days)' : 'Posts today', P.length) + tile('Avg completion', s.avgCompletionMin + ' min');
  chart('cTrend', { type: 'line', data: { labels: s.series.map((x) => x.day.slice(5)), datasets: [
    { label: 'Tasks completed', data: s.series.map((x) => x.completed), borderColor: '#3ddbb0', backgroundColor: '#3ddbb033', fill: true, tension: .3 },
    { label: 'Leads', data: s.series.map((x) => x.leads), borderColor: '#f5b041', tension: .3 },
    { label: 'Posts', data: s.series.map((x) => x.posts), borderColor: '#7aa7ff', tension: .3 }] }, options: { plugins: { legend: { position: 'bottom' } }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } } });
  chart('cStatus', { type: 'doughnut', data: { labels: STATUS, datasets: [{ data: [s.totals.queued, s.totals.inProgress, s.totals.blocked, s.totals.completed], backgroundColor: ['#6b7f7d', '#f5b041', '#ff6b6b', '#3ddbb0'], borderWidth: 0 }] }, options: { plugins: { legend: { position: 'bottom' } }, cutout: '62%' } });
  const ag = Object.values(s.perAgent);
  $('#cAgentTitle').textContent = w ? 'Completed per employee (7 days)' : "Today's output per employee";
  chart('cAgents', { type: 'bar', data: { labels: ag.map((a) => a.name.split(' ')[0]), datasets: [{ label: 'Tasks', data: ag.map((a) => (w ? a.completedWeek : a.todayOutput)), backgroundColor: '#3ddbb0' }] }, options: { plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } } });
  $('#agentTable').innerHTML = `<tr><th>Employee</th><th>Completed</th><th>${w ? 'This week' : 'Today'}</th><th>Pending</th><th>Blocked</th><th>Avg completion</th><th>KPIs</th></tr>` +
    ag.map((a) => `<tr><td>${a.emoji} <b>${esc(a.name)}</b><br><small class="muted">${esc(a.title)}</small></td><td>${a.completed}</td><td>${w ? a.completedWeek : a.todayOutput}</td><td>${a.pending}</td><td class="${a.blocked ? 'red' : ''}">${a.blocked}</td><td>${a.avgCompletionMin} min</td><td class="kp">${Object.entries(a.kpis).map(([k, v]) => `${esc(k)}: <b>${esc(v)}</b>`).join('<br>')}</td></tr>`).join('');
  $('#leadsTitle').textContent = `🎯 Sales — ${L.length} lead${L.length === 1 ? '' : 's'} ${w ? 'this week' : 'today'}`;
  $('#leadsTable').innerHTML = '<tr><th>Company</th><th>Contact</th><th>Country</th><th>Source</th><th>Score</th><th>Status</th></tr>' + (L.map((l) => `<tr><td><b>${esc(l.company)}</b><br><small class="muted">${esc(l.client)} · <a data-task="${l.taskId}">${l.taskId}</a></small></td><td>${l.website ? `<a href="${esc(/^https?:/.test(l.website) ? l.website : 'https://' + l.website)}" target="_blank" rel="noopener">website</a>` : ''}${l.website && l.phone ? '<br>' : ''}${esc(l.phone)}${!l.website && !l.phone ? esc(l.contactRole) : ''}</td><td>${esc(l.country)}</td><td><small>${/^OpenStreetMap /.test(l.source) ? `<a href="https://www.openstreetmap.org/${esc(l.source.slice(14))}" target="_blank" rel="noopener">OpenStreetMap</a>` : esc(l.source)}</small></td><td>${l.score}</td><td>${esc(l.status)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No leads in this period</td></tr>');
  $('#postsTitle').textContent = `✍️ Content — ${P.length} post${P.length === 1 ? '' : 's'} ${w ? 'this week' : 'today'}`;
  $('#postsTable').innerHTML = '<tr><th>Time</th><th>Platform</th><th>Title</th></tr>' + (P.map((p) => `<tr><td>${fmt(p.publishedAt)}</td><td>${esc(p.platform)}</td><td><a href="${esc(p.link)}" target="_blank">${esc(p.title)}</a></td></tr>`).join('') || '<tr><td colspan="3" class="muted">No posts in this period</td></tr>');
}

// ------------------------------------------------------------------ D) chat
const SUGGEST = {
  pm: ['How many projects/tasks are currently running?', 'What is the status of the sales team? How many leads were generated today? Give me the details.', 'How many posts were published today, and on which platforms?', 'Which tasks are blocked, and why?', 'Which employee completed the most tasks this week?', 'Assign a new task to the Content Writer: write 3 LinkedIn posts about our new service, due tomorrow.'],
  other: ['What are you working on right now?', 'What did you complete today?', 'Are you blocked on anything?'],
};
async function renderChat() {
  $('#threads').innerHTML = B.employees.map((e) => `<button class="${e.id === thread ? 'on' : ''}" data-thread="${e.id}"><span>${e.emoji}</span><div><b>${esc(e.name)}</b><small>${esc(e.title)}</small></div></button>`).join('');
  $$('#threads [data-thread]').forEach((b) => (b.onclick = () => { thread = b.dataset.thread; renderChat(); }));
  const e = emp(thread);
  $('#convoHead').innerHTML = `${e.emoji} <b>${esc(e.name)}</b> <span class="muted">${esc(e.title)} · answers from the live ledger${B.mode.llm ? ' · Claude' : ''}</span>`;
  const msgs = await api('/api/chat/' + thread);
  $('#msgs').innerHTML = msgs.length ? msgs.map(bubble).join('') : `<p class="muted center">Start a conversation with ${esc(e.name.split(' ')[0])}. Chat history is saved (and mirrored to the “Chat” tab of the Google Sheet).</p>`;
  $('#msgs').scrollTop = 1e9;
  $('#chips').innerHTML = (thread === 'pm' ? SUGGEST.pm : SUGGEST.other).map((q) => `<button class="chip">${esc(q)}</button>`).join('');
  $$('#chips .chip').forEach((c) => (c.onclick = () => send(c.textContent)));
}
const bubble = (m) => `<div class="msg ${m.role === 'boss' ? 'me' : ''}"><div class="who">${m.role === 'boss' ? 'You (Boss)' : esc(emp(m.role).name)} · ${fmt(m.at)}${m.engine ? ` · ${m.engine}` : ''}</div><div class="md">${md(m.text)}</div></div>`;
async function send(text) {
  if (!text.trim()) return;
  $('#chatInput').value = '';
  $('#msgs').insertAdjacentHTML('beforeend', bubble({ role: 'boss', text, at: new Date().toISOString() }) + '<div class="msg typing" id="typing">…</div>');
  $('#msgs').scrollTop = 1e9;
  try { await api('/api/chat/' + thread, { method: 'POST', body: { text } }); } catch (e) { toast('❌ ' + esc(e.message), 'err'); }
  renderChat();
}
$('#chatForm').onsubmit = (e) => { e.preventDefault(); send($('#chatInput').value); };

// ------------------------------------------------------------------ plan
function renderPlan() {
  const a = B.agency;
  $('#planIntro').innerHTML = `<h3>${esc(a.name)} — ${esc(a.type)}</h3><p><i>${esc(a.tagline)}</i></p><p><b>Problem:</b> ${esc(a.problem)}</p><p><b>Client:</b> ${esc(a.client)}</p><p><b>Services:</b></p><ol>${a.services.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
    <p><b>Active client accounts:</b> ${B.clients.map((c) => `${esc(c.name)} (${esc(c.product)}, ${esc(c.origin)} → ${c.targets.map(esc).join(', ')})`).join(' · ')}</p>`;
  $('#rolesTable').innerHTML = '<tr><th>Employee</th><th>Starting kit</th><th>Responsibilities</th><th>Inputs</th><th>Outputs</th><th>Tools</th><th>KPIs</th><th>Reports to → hands off to</th></tr>' +
    B.employees.map((e) => `<tr><td>${e.emoji} <b>${esc(e.name)}</b><br><small>${esc(e.title)}</small></td><td>${e.kit?.installed ? `${esc(e.kit.name)}<br><small class="muted">v${esc(e.kit.version)}</small>` : '-'}</td><td>${esc(e.responsibilities)}</td><td>${esc(e.inputs)}</td><td>${esc(e.outputs)}</td><td>${e.tools.map(esc).join(', ')}</td><td>${e.kpis.map(esc).join(', ')}</td><td>${esc(e.reportsTo === 'Boss' ? 'Boss' : emp(e.reportsTo).name)} → ${e.handsOffTo.map((h) => esc(emp(h).name.split(' ')[0])).join(', ')}</td></tr>`).join('');
  const el = $('#mermaid');
  if (!el.dataset.done) {
    el.textContent = `flowchart TB
  BOSS([👤 Boss]) -- "goals · tasks · chat" --> PM[🧭 Aria — Project Manager]
  BOSS -. "direct task to any employee" .-> L
  PM -- delegates --> R[🌍 Marco<br/>Market Research]
  PM --> CO[📑 Omar<br/>Compliance]
  PM --> PR[💱 Yuki<br/>Pricing]
  PM --> L[🎯 Sara<br/>Lead Hunter]
  PM --> C[✍️ Lena<br/>Content]
  R -- top markets --> CO
  CO -- duties --> PR
  R -- target country --> L
  L -- leads --> O[✉️ Daniel<br/>Outreach]
  PR -- quotes --> O
  C -- posts --> O
  O --> A[📊 Priya<br/>Analyst]
  A -- "KPIs · bottlenecks" --> PM
  PM -- "ledger rows" --> GS[(Google Sheet ledger)]
  PM -- "daily email" --> MAIL[[Gmail bulletin]]
  GS --> DASH[[Boss Command Center]]`;
    import('https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.esm.min.mjs').then((m) => { m.default.initialize({ startOnLoad: false, theme: 'dark' }); m.default.run({ nodes: [el] }); el.dataset.done = 1; });
  }
}

// ------------------------------------------------------------------ live updates (SSE)
function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => { $('#liveText').textContent = 'live'; document.body.classList.add('online'); };
  es.onerror = () => { $('#liveText').textContent = 'reconnecting…'; document.body.classList.remove('online'); };
  es.onmessage = (m) => {
    const ev = JSON.parse(m.data);
    if (ev.type === 'task') {
      const t = ev.payload;
      if (t.status === 'Completed') toast(`✅ ${t.id} completed by ${esc(emp(t.agentId).name.split(' ')[0])}`, 'ok');
      if (t.status === 'Blocked') toast(`⛔ ${t.id} blocked: ${esc(t.blockedReason)}`, 'err');
      if (t.status === 'In Progress') toast(`⚙️ ${esc(emp(t.agentId).name.split(' ')[0])} started ${t.id}`);
      if (!$('#modal').hidden && $('#modalBody .mono')?.textContent === t.id) openTask(t.id);
    }
    if (view === 'chat' || view === 'plan' || view === 'assign' && ev.type !== 'task') return; // these views refresh themselves
    clearTimeout(window._r); window._r = setTimeout(render, 400);
  };
}

// ------------------------------------------------------------------ boot
(async () => {
  B = await api('/api/bootstrap');
  const m = B.mode;
  $('#modes').innerHTML = `<span class="mode ${m.llm ? 'on' : ''}">${m.llm ? '🧠 Claude ' + esc(m.model) : '🌐 Open public data'}</span>
    <span class="mode ${m.sheets ? 'on' : ''}">${m.sheets ? (m.sheetUrl ? `<a href="${esc(m.sheetUrl)}" target="_blank">📗 Google Sheet ledger ↗</a>` : '📗 Sheet ledger on') : '📗 Sheet ledger off'}</span>
    <span class="mode ${m.autopilot ? 'on' : ''}">🤖 Autopilot ${m.autopilot ? 'on' : 'off'}</span>`;
  $('#subtitle').textContent = `${B.agency.name} · ${B.agency.type}`;
  fillSelects();
  connect();
  go('overview');
})();
