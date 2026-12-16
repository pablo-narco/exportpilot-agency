import { config, agency, employees, clients, employeeById, ROOT } from './config.js';
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import cron from 'node-cron';
import { db, bus, save } from './db.js';
import { createTask, filterTasks, getTask, setStatus } from './tasks.js';
import { agencyStats, agentReport, dailyEmail, tasksCsv, reportCsv } from './reports.js';
import { chat, history, logReport } from './chat.js';
import { startWorkers, runDailyPlan } from './agents.js';
import { sheets, bridgeEnabled, bridgeState, hydrateFromSheet } from './sheets.js';
import { llmEnabled } from './llm.js';
import { kits } from './kits.js';

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

// After a cold start, wait until the ledger is restored from the Google Sheet before answering with data.
let markReady; const ready = new Promise((r) => { markReady = r; });
const NO_DATA = ['/healthz', '/login', '/api/login', '/api/logout'];
app.use((req, _res, next) => { if (NO_DATA.includes(req.path) || req.path.startsWith('/assets')) next(); else ready.then(() => next()); });

// ------------------------------------------------------------------ auth (HMAC-signed cookie, single Boss account)
const sign = (v) => crypto.createHmac('sha256', config.sessionSecret).update(v).digest('base64url');
const makeToken = (user) => { const v = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + 7 * 864e5 })).toString('base64url'); return `${v}.${sign(v)}`; };
function readToken(req) {
  const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('boss='))?.slice(5);
  if (!raw) return null;
  const [v, s] = raw.split('.');
  if (!v || !s || s.length !== sign(v).length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(sign(v)))) return null;
  const data = JSON.parse(Buffer.from(v, 'base64url').toString());
  return data.exp > Date.now() ? data.u : null;
}
const safeEq = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (safeEq(username, config.bossUser) && safeEq(password, config.bossPassword)) {
    const secure = req.secure ? '; Secure' : '';
    res.setHeader('Set-Cookie', `boss=${makeToken(username)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 86400}${secure}`);
    return res.json({ ok: true });
  }
  setTimeout(() => res.status(401).json({ ok: false, error: 'Invalid username or password' }), 600);
});
app.post('/api/logout', (_req, res) => { res.setHeader('Set-Cookie', 'boss=; Path=/; Max-Age=0'); res.json({ ok: true }); });

// Public, unauthenticated routes
app.get('/healthz', (_req, res) => res.json({ ok: true, tasks: db.tasks.length }));
app.get('/login', (_req, res) => res.sendFile(path.join(ROOT, 'public', 'login.html')));
app.use('/assets', express.static(path.join(ROOT, 'public', 'assets')));
app.get('/posts/:id', (req, res) => {
  const p = db.posts.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).send('Post not found');
  res.send(page(`${p.title}`, `<p class="muted">For ${esc(p.platform)} · published ${new Date(p.publishedAt).toLocaleString('en-GB')}${p.client ? ` · ${esc(p.client)}` : ''}</p><div class="md" data-md="${esc(p.body || p.title)}"></div><p class="muted">Published by ${esc(employeeById.content.name)}, ${esc(agency.name)} Content Hub · task ${esc(p.taskId)}</p><p><a class="btn" target="_blank" rel="noopener" href="https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(p.link)}">Share on LinkedIn</a></p>`));
});
// Called by the Apps Script daily trigger (token-protected).
app.get('/api/bridge/daily-report', (req, res) => {
  if (!config.bridgeToken || !safeEq(req.query.token || '', config.bridgeToken)) return res.status(403).json({ error: 'bad token' });
  runDailyPlan();
  const mail = dailyEmail();
  logReport(mail.subject);
  res.json(mail);
});

// Everything below requires the Boss
app.use((req, res, next) => {
  if (readToken(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'login required' });
  res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
});

app.get('/', (_req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));
app.use('/app', express.static(path.join(ROOT, 'public', 'app')));

app.get('/api/bootstrap', (_req, res) => res.json({
  agency, clients,
  employees: employees.map(({ id, name, title, emoji, isManager, responsibilities, inputs, outputs, tools, kpis, reportsTo, handsOffTo }) => ({ id, name, title, emoji, isManager: !!isManager, responsibilities, inputs, outputs, tools, kpis, reportsTo, handsOffTo, kit: kits[id] })),
  mode: { llm: llmEnabled(), model: llmEnabled() ? config.model : null, sheets: bridgeEnabled(), bridge: bridgeState, bossEmail: !!config.bossEmail, autopilot: config.autopilot, sheetUrl: process.env.SHEET_URL || '' },
}));

app.get('/api/tasks', (req, res) => res.json(filterTasks({ agentId: req.query.agent || undefined, status: req.query.status || undefined, priority: req.query.priority || undefined, date: req.query.date || undefined, q: req.query.q || undefined })));
app.post('/api/tasks', (req, res) => {
  try {
    const { title, description, agentId, priority, deadline } = req.body;
    res.json(createTask({ title, description, agentId, priority, deadline, assignedBy: 'Boss' }));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/tasks/:id', (req, res) => {
  const t = getTask(req.params.id);
  if (!t) return res.status(404).json({ error: 'not found' });
  res.json({ ...t, subtasks: db.tasks.filter((x) => x.parentId === t.id).map(({ id, agentId, title, status }) => ({ id, agentId, title, status })),
    leads: db.leads.filter((l) => l.taskId === t.id), posts: db.posts.filter((p) => p.taskId === t.id).map(({ body, ...p }) => p) });
});
// Boss can add missing info to a blocked task and re-queue it, or re-prioritise.
app.patch('/api/tasks/:id', (req, res) => {
  const t = getTask(req.params.id);
  if (!t) return res.status(404).json({ error: 'not found' });
  const { note, priority, deadline, requeue } = req.body || {};
  if (priority) t.priority = priority;
  if (deadline) t.deadline = deadline;
  if (note) t.description = `${t.description}\n\nBoss update: ${note}`.trim();
  if (requeue || t.status === 'Blocked') setStatus(t, 'Queued', { note: note ? 'Boss added info and re-queued' : 'Re-queued by Boss' });
  else setStatus(t, t.status, { note: 'Updated by Boss' });
  res.json(t);
});

app.get('/api/overview', (_req, res) => res.json(employees.map((e) => agentReport(e.id))));
app.get('/api/reports', (_req, res) => res.json(agencyStats()));
app.get('/api/leads', (_req, res) => res.json([...db.leads].reverse()));
app.get('/api/posts', (_req, res) => res.json([...db.posts].reverse().map(({ body, ...p }) => p)));
app.get('/api/export/tasks.csv', (_req, res) => res.type('text/csv').attachment('exportpilot-ledger.csv').send(tasksCsv()));
app.get('/api/export/report.csv', (req, res) => res.type('text/csv').attachment(`exportpilot-${req.query.period || 'daily'}-report.csv`).send(reportCsv(req.query.period)));
app.get('/api/export/leads.csv', (_req, res) => {
  const rows = [['Lead ID', 'Created', 'Company', 'Contact Role', 'Country', 'Industry', 'Source', 'Score', 'Status', 'Client', 'Task ID'], ...db.leads.map((l) => [l.id, l.createdAt, l.company, l.contactRole, l.country, l.industry, l.source, l.score, l.status, l.client, l.taskId])];
  res.type('text/csv').attachment('exportpilot-leads.csv').send(rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n'));
});
app.get('/report/print', (_req, res) => res.send('<!doctype html><meta charset="utf-8"><title>ExportPilot AI report</title>' + dailyEmail().html + '<script>setTimeout(()=>print(),400)</script>'));
app.get('/output/:id', (req, res) => {
  const t = getTask(req.params.id);
  if (!t) return res.status(404).send('Task not found');
  res.send(page(`${t.id} · ${t.title}`, `<p class="muted">${esc(employeeById[t.agentId].name)} — ${esc(employeeById[t.agentId].title)} · ${esc(t.status)} · completed ${t.completedAt ? new Date(t.completedAt).toLocaleString('en-GB') : '—'}</p>${t.blockedReason ? `<p class="blocked">⛔ ${esc(t.blockedReason)}</p>` : ''}<div class="md" data-md="${esc(t.output || '_No output yet._')}"></div>`));
});

app.get('/api/chat/:thread', (req, res) => res.json(history(req.params.thread)));
app.post('/api/chat/:thread', async (req, res) => {
  try { res.json(await chat(req.params.thread, String(req.body.text || '').slice(0, 2000))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/email/send-now', async (_req, res) => {
  const mail = dailyEmail();
  if (!bridgeEnabled() || !config.bossEmail) return res.status(400).json({ error: 'Configure SHEETS_BRIDGE_URL and BOSS_EMAIL first', preview: mail });
  const r = await sheets.sendEmail(config.bossEmail, mail.subject, mail.html);
  if (r?.error) return res.status(502).json({ error: r.error });
  logReport(mail.subject);
  res.json({ ok: true, subject: mail.subject });
});
app.get('/api/email/preview', (_req, res) => res.send(dailyEmail().html));
app.post('/api/autopilot/run', (_req, res) => res.json(runDailyPlan(true)));
app.get('/api/bridge/test', async (_req, res) => { try { res.json(await sheets.ping()); } catch (e) { res.status(502).json({ error: e.message }); } });

// Live updates (Server-Sent Events)
app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  bus.on('event', send);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { bus.off('event', send); clearInterval(ping); });
});

// ------------------------------------------------------------------ helpers
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<link rel="stylesheet" href="/assets/doc.css"></head><body><main><a href="/" class="muted">← ${esc(agency.name)}</a><h1>${esc(title)}</h1>${body}</main>
<script src="https://cdn.jsdelivr.net/npm/marked@12/marked.min.js"></script><script src="https://cdn.jsdelivr.net/npm/dompurify@3/dist/purify.min.js"></script>
<script>document.querySelectorAll('.md').forEach(e=>{e.innerHTML=DOMPurify.sanitize(marked.parse(e.dataset.md))})</script></body></html>`;
}

// ------------------------------------------------------------------ boot
// Listen first so the host's health check passes, then restore from the Sheet in the background.
app.listen(config.port, async () => {
  console.log('[boot] listening; restoring ledger from Google Sheet…');
  await hydrateFromSheet().catch((e) => console.error('[boot] hydrate error', e.message));
  markReady();
  startWorkers();
  if (config.autopilot) {
    runDailyPlan();
    setInterval(() => runDailyPlan(), 10 * 60 * 1000); // catches up after a sleeping instance wakes
    cron.schedule('0 9 * * *', () => runDailyPlan(), { timezone: process.env.TZ });
  }
  console.log(`\n🧭 ${agency.name} Boss Command Center → http://localhost:${config.port}`);
  console.log(`   Boss login: ${config.bossUser} / ${config.bossPassword === 'ExportPilot2026!' ? 'ExportPilot2026! (default — set BOSS_PASSWORD)' : '(from env)'}`);
  console.log(`   Claude API: ${llmEnabled() ? config.model : 'OFF (open public data)'} · Google Sheet bridge: ${bridgeEnabled() ? 'ON' : 'OFF'} · Autopilot: ${config.autopilot ? 'ON' : 'OFF'}\n`);
});
