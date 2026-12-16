// Checks the assignment criteria end to end against a local server and an in-memory stand-in for the Google Sheet.
// Run: npm test
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
const sheets = {}; let mails = 0;
http.createServer((q, s) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { const d = JSON.parse(b || '{}'); const o = { ok: d.token === 'tok' }; if (o.ok) {
  if (d.action === 'upsertTask' || d.action === 'append') { const t = (sheets[d.sheet] ||= { h: d.headers, rows: [] }); const i = d.action === 'upsertTask' ? t.rows.findIndex((r) => r[0] === d.key) : -1; if (i > -1) t.rows[i] = d.row; else t.rows.push(d.row); if (d.row.some((v) => /\n/.test(String(v)))) throw Error('line break in ' + d.sheet); if (d.row.length !== t.h.length) throw Error('row/header mismatch ' + d.sheet); }
  if (d.action === 'dump') o.sheets = Object.fromEntries(Object.entries(sheets).map(([n, t]) => [n, t.rows.map((r) => Object.fromEntries(t.h.map((h, j) => [h, String(r[j] ?? '').replace(/^'/, '')])))]));
  if (d.action === 'sendEmail') mails++; } s.end(JSON.stringify(o)); }); }).listen(4555);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const B = 'http://localhost:3126'; let cookie = ''; let bad = 0;
const ok = (n, c, x = '') => { if (!c) bad++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${c ? '' : `  → ${typeof x === 'string' ? x.slice(0, 500) : JSON.stringify(x).slice(0, 500)}`}`); };
const start = async () => { const p = spawn('node', ['src/server.js'], { env: { ...process.env, ANTHROPIC_API_KEY: '', PORT: 3126, DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ep-')), WORK_MIN_MS: 300, WORK_MAX_MS: 700, SHEETS_BRIDGE_URL: 'http://localhost:4555', BRIDGE_TOKEN: 'tok', BOSS_EMAIL: 'x@example.com', PUBLIC_URL: B, BOSS_USER: 'boss', BOSS_PASSWORD: 'local-test', SESSION_SECRET: 's' }, stdio: ['ignore', 'ignore', 'inherit'] }); for (let i = 0; i < 40; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch { /* starting */ } await sleep(250); } return p; };
const api = async (p, body, method) => { const r = await fetch(B + p, { method: method || (body ? 'POST' : 'GET'), redirect: 'manual', headers: { 'Content-Type': 'application/json', cookie }, body: body && JSON.stringify(body) }); const c = r.headers.get('set-cookie'); if (c) cookie = c.split(';')[0]; const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { s: r.status, j }; };
const settle = async () => { for (let i = 0; i < 150; i++) { const t = (await api('/api/tasks')).j; if (t.every((x) => ['Completed', 'Blocked'].includes(x.status))) return t; await sleep(500); } throw Error('tasks never settled'); };
const chat = async (q, who = 'pm') => (await api('/api/chat/' + who, { text: q })).j.text;

let srv = await start();
ok('Dashboard is closed without login', (await api('/')).s === 302 && (await api('/api/tasks')).s === 401);
ok('Wrong password is refused', (await api('/api/login', { username: 'boss', password: 'no' })).s === 401);
ok('Boss can sign in', (await api('/api/login', { username: 'boss', password: 'local-test' })).s === 200);
let tasks = await settle();
ok('PM autopilot gives work to all 7 specialists', new Set(tasks.map((t) => t.agentId)).size === 7, tasks);
ok('Only the quote without a unit cost is blocked', tasks.filter((t) => t.status === 'Blocked').map((t) => t.agentId).join() === 'pricing', tasks.filter((t) => t.status === 'Blocked'));
const leads0 = (await api('/api/leads')).j;
ok('Leads are real companies with a source and a contact', leads0.length > 0 && leads0.every((l) => /OpenStreetMap (node|way|relation)\/\d+/.test(l.source) && (l.website || l.phone)), leads0);
const tom = new Date(Date.now() + 864e5).toLocaleDateString('en-CA');
const pm = (await api('/api/tasks', { agentId: 'pm', title: 'Launch export campaign: Steppe Organics buckwheat to Germany', description: 'Unit cost $0.85/kg, freight 8%.', priority: 'High', deadline: tom })).j;
const direct = (await api('/api/tasks', { agentId: 'leads', title: 'Find 8 buyers in Poland for AltaiWool Textiles', description: 'Wool knitwear.', priority: 'Urgent', deadline: tom })).j;
tasks = await settle(); const kids = tasks.filter((t) => t.parentId === pm.id);
ok('PM splits a campaign into 7 sub-tasks and all finish', kids.length === 7 && kids.every((k) => k.status === 'Completed'), kids.map((k) => [k.agentId, k.status, k.blockedReason]));
ok('PM audits the campaign', /PM audit/.test((await api('/api/tasks/' + pm.id)).j.output));
const price = kids.find((k) => k.agentId === 'pricing'); ok('Quote uses the real unit cost', /\$0\.85 per kg/.test(price.output) && /freight 8%/.test(price.output), price.output);
ok('Direct task gives exactly 8 leads in Poland', (await api('/api/tasks/' + direct.id)).j.leads.filter((l) => l.country === 'Poland').length === 8);
ok('No company appears twice', new Set((await api('/api/leads')).j.map((l) => l.company)).size === (await api('/api/leads')).j.length);
ok('All 8 ai-employees kits are installed and linked', (await api('/api/bootstrap')).j.employees.every((e) => e.kit.installed && e.kit.version) && new Set((await api('/api/bootstrap')).j.employees.map((e) => e.kit.slug)).size === 8);
ok('Outreach drafts pass the kit copy check', /passed the copy check/.test(kids.find((k) => k.agentId === 'outreach').output), kids.find((k) => k.agentId === 'outreach').output);
const blk = tasks.find((t) => t.status === 'Blocked'); await api('/api/tasks/' + blk.id, { note: 'cost €14.50 per piece', requeue: true }, 'PATCH'); tasks = await settle();
ok('Boss can unblock a task', tasks.find((t) => t.id === blk.id).status === 'Completed', tasks.find((t) => t.id === blk.id));
for (const id of ['researcher', 'leads', 'outreach', 'content', 'compliance', 'analyst']) { await api('/api/tasks', { agentId: id, title: id === 'compliance' ? 'Compliance pack for BalticTimber to Denmark' : 'Check BalticTimber Components in Denmark', description: '', priority: 'Low', deadline: tom }); if (id === 'leads') await settle(); }
tasks = await settle(); const comp = tasks.find((t) => /BalticTimber to Denmark/.test(t.title));
ok('Latvia → Denmark is treated as inside the EU', /no customs duty/.test(comp.output), comp.output);
ok('No output contains broken values', !tasks.some((t) => /undefined|NaN|\[object|null/.test(t.output + t.summary)), tasks.filter((t) => /undefined|NaN|\[object|null/.test(t.output + t.summary)).map((t) => t.output));
await api('/api/tasks', { agentId: 'compliance', title: 'Compliance pack for Steppe Organics', description: 'No country given', priority: 'Low', deadline: tom }); await settle();
const st = (await api('/api/reports')).j;
let a = await chat('How many projects/tasks are currently running?'); ok('Q1 running tasks', a.includes(`**${st.totals.inProgress} tasks are running`), a);
a = await chat('What is the status of the sales team? How many leads were generated today? Give me the details.'); ok('Q2 leads today with details', a.includes(`today: ${st.today.leads}**`) && a.includes('| Company |'), a);
a = await chat('How many posts were published today, and on which platforms?'); ok('Q3 posts and platforms', a.startsWith(`**${st.today.posts} posts published today**`) && /LinkedIn/.test(a), a);
a = await chat('Which tasks are blocked, and why?'); ok('Q4 blocked and why', /Compliance pack for Steppe/.test(a) && /Why: Destination country/.test(a), a);
a = await chat('Which employee completed the most tasks this week?'); const best = Object.values(st.perAgent).sort((x, y) => y.completedWeek - x.completedWeek)[0]; ok('Q5 top employee', a.includes(best.name) && a.includes(`**${best.completedWeek}**`), a);
a = await chat('Assign a new task to the Content Writer: write 3 LinkedIn posts about our new service, due tomorrow.'); const cid = a.match(/T-\d+/)?.[0]; tasks = await settle(); const ct = (await api('/api/tasks/' + cid)).j; ok('Q6 chat creates the task and 3 posts appear', ct.agentId === 'content' && ct.deadline === tom && ct.posts.length === 3, ct);
ok('Employee chat answers about its own work', /Sara Okafor/.test(await chat('What are you working on?', 'leads')));
ok('Filters work', (await api('/api/tasks?agent=leads&status=Completed&priority=Urgent&date=' + new Date().toLocaleDateString('en-CA'))).j.every((t) => t.agentId === 'leads' && t.priority === 'Urgent'));
ok('CSV exports', (await api('/api/export/report.csv?period=weekly')).s === 200 && (await api('/api/export/tasks.csv')).j.includes('Task ID') && (await api('/report/print')).s === 200);
ok('Email can be sent from the dashboard', (await api('/api/email/send-now', {})).s === 200 && mails === 1);
ok('Daily email for the trigger', /Blocked/.test((await api('/api/bridge/daily-report?token=tok')).j.html) && (await api('/api/bridge/daily-report?token=x')).s === 403);
const post = (await api('/api/posts')).j[0]; ok('Public post page with share button', /Share on LinkedIn/.test((await fetch(post.link).then((r) => r.text()))));
await sleep(1500); const before = (await api('/api/reports')).j; const out1 = (await api('/api/tasks/' + price.id)).j.output;
ok('Every task is in the Sheet with the same status', before.totals.all === sheets.Ledger.rows.length && tasks.every((t) => sheets.Ledger.rows.find((r) => r[0] === t.id)?.[6] === t.status));
srv.kill(); await sleep(500); srv = await start(); const after = (await api('/api/reports')).j;
ok('After a restart the numbers are the same', JSON.stringify(before.totals) === JSON.stringify(after.totals) && before.today.leads === after.today.leads && before.perAgent.pm.kpis['Daily reports sent'] === after.perAgent.pm.kpis['Daily reports sent'], [before.totals, after.totals, before.perAgent.pm.kpis, after.perAgent.pm.kpis]);
ok('After a restart outputs, posts and chat are intact', (await api('/api/tasks/' + price.id)).j.output === out1 && (await api('/api/chat/pm')).j.length > 10 && /[A-Za-z]{4}/.test(await fetch(post.link).then((r) => r.text())));
if (process.argv[2] === '--show') for (const id of ['researcher', 'leads', 'outreach', 'compliance', 'pricing', 'content']) console.log('\n#####', id, '\n' + kids.find((k) => k.agentId === id).output);
srv.kill(); console.log(bad ? `\n${bad} check(s) failed` : '\nAll checks passed'); process.exit(bad ? 1 : 0);
