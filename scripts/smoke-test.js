// End-to-end check against a running agency: login → assign tasks → watch statuses → ask the 6 required chat questions.
// Usage: BASE_URL=https://your-app.onrender.com BOSS_USER=boss BOSS_PASSWORD=... node scripts/smoke-test.js
const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
let cookie = '';
async function api(path, body, method) {
  const r = await fetch(BASE + path, { method: method || (body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path} → ${r.status} ${JSON.stringify(data)}`);
  return data;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (s) => console.log('\n' + '─'.repeat(70) + '\n' + s);

await api('/api/login', { username: process.env.BOSS_USER || 'boss', password: process.env.BOSS_PASSWORD || 'ExportPilot2026!' });
console.log('✔ logged in as Boss');

const tomorrow = new Date(Date.now() + 864e5).toLocaleDateString('en-CA');
const t1 = await api('/api/tasks', { agentId: 'pm', title: 'Launch export campaign: Steppe Organics buckwheat to Germany', description: 'Full go-to-market for Steppe Organics in Germany. Unit cost $0.85/kg EXW.', priority: 'High', deadline: tomorrow });
const t2 = await api('/api/tasks', { agentId: 'leads', title: 'Find 8 buyer leads in Poland for AltaiWool Textiles', description: 'Wool knitwear wholesalers and distributors.', priority: 'Urgent', deadline: tomorrow });
console.log(`✔ assigned ${t1.id} → Project Manager, ${t2.id} → Lead Hunter`);

for (let i = 0; i < 20; i++) {
  const a = await api(`/api/tasks/${t1.id}`); const b = await api(`/api/tasks/${t2.id}`);
  process.stdout.write(`\r  ${t1.id}: ${a.status.padEnd(12)} ${t2.id}: ${b.status.padEnd(12)}`);
  if (a.status === 'Completed' && ['Completed', 'Blocked'].includes(b.status)) break;
  await sleep(1500);
}
console.log();

const questions = [
  'How many projects/tasks are currently running?',
  'What is the status of the sales team? How many leads were generated today? Give me the details.',
  'How many posts were published today, and on which platforms?',
  'Which tasks are blocked, and why?',
  'Which employee completed the most tasks this week?',
  'Assign a new task to the Content Writer: write 3 LinkedIn posts about our new service, due tomorrow.',
];
for (const q of questions) {
  const r = await api('/api/chat/pm', { text: q });
  line(`👤 ${q}\n\n🧭 [${r.engine}] ${r.text}`);
}
const s = await api('/api/reports');
line(`Ledger totals: ${JSON.stringify(s.totals)} · today: ${JSON.stringify(s.today)}`);
