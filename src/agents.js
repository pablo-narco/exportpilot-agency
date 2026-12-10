// The autonomous workforce: a worker loop that lets each of the 8 employees pick up
// its queued tasks, work on them (Claude API or offline generator), and update status.
import { z } from 'zod';
import { config, agency, clients, employees, employeeById, specialists, dayKey } from './config.js';
import { db, save, emit, nextId } from './db.js';
import { createTask, setStatus } from './tasks.js';
import { sheets } from './sheets.js';
import { llmEnabled, structured } from './llm.js';
import { agencyStats } from './reports.js';

const COUNTRIES = ['Germany', 'Netherlands', 'United Arab Emirates', 'UAE', 'Poland', 'Italy', 'Japan', 'United Kingdom', 'UK', 'Denmark',
  'Saudi Arabia', 'France', 'Spain', 'Turkey', 'China', 'South Korea', 'USA', 'United States', 'Canada', 'Uzbekistan', 'Kazakhstan',
  'Russia', 'Georgia', 'Azerbaijan', 'India', 'Singapore', 'Malaysia', 'Qatar', 'Sweden', 'Finland', 'Norway', 'Austria', 'Switzerland', 'Belgium', 'Czech Republic', 'Romania', 'Latvia', 'Lithuania', 'Estonia'];
const PRIORITY_RANK = { Urgent: 0, High: 1, Medium: 2, Low: 3 };

export const detectCountries = (text) => {
  const found = COUNTRIES.filter((c) => new RegExp(`\\b${c}\\b`, 'i').test(text));
  return [...new Set(found.map((c) => ({ UAE: 'United Arab Emirates', UK: 'United Kingdom', USA: 'United States' }[c] || c)))];
};
export const detectClient = (text) => {
  const t = text.toLowerCase();
  return clients.find((c) => t.includes(c.name.toLowerCase()) || t.includes(c.name.split(' ')[0].toLowerCase()) ||
    c.product.split(/[ ,]+/).some((w) => w.length > 4 && t.includes(w.toLowerCase())));
};
const numberIn = (text, word, def, max) => {
  const m = text.match(new RegExp(`(\\d+)\\s*(?:new\\s+)?(?:\\w+\\s+)?${word}`, 'i'));
  return Math.min(max, m ? Number(m[1]) : def);
};
const pick = (arr, seed) => arr[Math.abs(seed) % arr.length];
const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7);

// ---------------------------------------------------------------- structured output schema
const WorkSchema = z.object({
  status: z.enum(['completed', 'blocked']),
  blocked_reason: z.string().describe('Empty unless status is blocked: what exact input is missing and from whom'),
  summary: z.string().describe('One-sentence summary of what was produced'),
  output_markdown: z.string().describe('The full deliverable in Markdown'),
  leads: z.array(z.object({
    company: z.string(), contact_role: z.string(), country: z.string(), industry: z.string(),
    website: z.string(), score: z.number().describe('0-100 fit score'), source: z.string(),
  })).describe('Only for the Lead Hunter; otherwise empty'),
  posts: z.array(z.object({ platform: z.string(), title: z.string(), body: z.string() })).describe('Only for the Content Writer; otherwise empty'),
  subtasks: z.array(z.object({
    agent_id: z.enum(['researcher', 'leads', 'outreach', 'content', 'compliance', 'pricing', 'analyst']),
    title: z.string(), description: z.string(), priority: z.enum(['Urgent', 'High', 'Medium', 'Low']),
  })).describe('Only for the Project Manager; otherwise empty'),
});

// ---------------------------------------------------------------- pre-checks (realistic blockers)
function precheck(emp, task) {
  const text = `${task.title} ${task.description}`;
  if (emp.id === 'compliance' && !detectCountries(text).length) {
    return 'Destination country is missing — a compliance pack (HS code, duties, certificates) is country-specific. Please add the target country.';
  }
  if (emp.id === 'pricing' && !/(\$|usd|eur|€|kzt|₸|cost|price)\s*\d|\d+(\.\d+)?\s*(\$|usd|eur|€|kzt|₸)/i.test(text)) {
    return 'Ex-works unit cost is missing — I need the client’s production cost per unit (e.g. "cost $1.20/kg") to build the EXW/FOB/CIF/DAP ladder. Waiting on the client via PM.';
  }
  return null;
}

// ---------------------------------------------------------------- LLM work
async function llmWork(emp, task) {
  const recent = db.tasks.filter((t) => t.status === 'Completed' && t.id !== task.id).slice(-8)
    .map((t) => `- ${t.id} [${employeeById[t.agentId].name}] ${t.title}`).join('\n');
  const system = `You are ${emp.name}, ${emp.title} at ${agency.name} — ${agency.type}. ${agency.tagline}
Your responsibilities: ${emp.responsibilities}
Your inputs: ${emp.inputs}
Your outputs: ${emp.outputs}
Agency clients (B2B manufacturers we serve): ${JSON.stringify(clients)}
Today is ${dayKey()}.
Do the task for real and return a professional, specific deliverable. Use your best knowledge of real trade data, tariffs, certificates, buyers and prices; when a figure is an estimate, say so.
If a critical input is missing and you cannot reasonably assume it, return status "blocked" with a precise blocked_reason. Otherwise status "completed".
${emp.id === 'leads' ? 'Return each buyer lead in `leads` (real, existing importers/distributors where you are confident; mark uncertain ones in source as "AI research — verify").' : ''}
${emp.id === 'content' ? 'Return each finished post in `posts` (platform, title, full body).' : ''}
${emp.id === 'pm' ? 'Break the Boss goal into 2-7 concrete sub-tasks for the specialists and return them in `subtasks`. output_markdown is your delegation plan.' : ''}
${emp.id === 'analyst' ? 'Base your report strictly on the LIVE AGENCY DATA in the task message.' : ''}`;
  let user = `Task ${task.id} (priority ${task.priority}${task.deadline ? `, due ${task.deadline}` : ''}) assigned by ${task.assignedBy}:
Title: ${task.title}
Description: ${task.description || '(none)'}
Recently completed agency work:\n${recent || '(none yet)'}`;
  if (emp.id === 'analyst') user += `\n\nLIVE AGENCY DATA:\n${JSON.stringify(agencyStats(), null, 1)}`;
  return structured({ system, user, schema: WorkSchema });
}

// ---------------------------------------------------------------- offline generators
function offlineWork(emp, task) {
  const text = `${task.title} ${task.description}`;
  const client = detectClient(text) || pick(clients, hash(task.id));
  const countries = detectCountries(text).length ? detectCountries(text) : client.targets;
  const seed = hash(task.id + text);
  const base = { status: 'completed', blocked_reason: '', leads: [], posts: [], subtasks: [] };

  switch (emp.id) {
    case 'pm': {
      const t = text.toLowerCase();
      const want = [];
      const add = (agent_id, title, description, priority = task.priority) => want.push({ agent_id, title, description, priority });
      const ctry = countries.join(', ');
      const broad = /launch|campaign|enter|expand|export plan|go to market|new market|full/.test(t);
      if (broad || /market|research|countr/.test(t)) add('researcher', `Market selection: ${client.product} → ${ctry}`, `Score ${ctry} for ${client.name} (${client.product}, origin ${client.origin}). Demand, tariffs, competitors, price level.`);
      if (broad || /complian|hs code|certif|document|customs/.test(t)) add('compliance', `Compliance pack: ${client.product} to ${countries[0]}`, `HS code, duties, certificates and document checklist for ${client.name} exporting ${client.product} from ${client.origin} to ${countries[0]}.`);
      if (broad || /price|quote|incoterm|cost/.test(t)) add('pricing', `Export quote ladder for ${client.name}`, `Build EXW/FOB/CIF/DAP quotes for ${client.product} to ${countries[0]}. ${(task.description.match(/(cost|price)[^.]*\d[^.]*/i) || [''])[0]}`);
      if (broad || /lead|buyer|distribut|import|sales/.test(t)) add('leads', `Find 6 buyer leads in ${countries[0]} for ${client.name}`, `Importers / distributors / wholesalers of ${client.product} in ${countries[0]}.`);
      if (broad || /outreach|email|sequence|meeting/.test(t)) add('outreach', `Outreach sequence for ${client.name} leads in ${countries[0]}`, `3-step email + LinkedIn sequence to the newest ${countries[0]} leads for ${client.name}.`);
      if (broad || /content|post|linkedin|catalog/.test(t)) add('content', `2 LinkedIn posts for ${client.name}`, `Publish 2 LinkedIn posts positioning ${client.name} (${client.product}) for buyers in ${ctry}.`);
      if (broad || /kpi|report|performance|bottleneck/.test(t)) add('analyst', 'KPI review after campaign kickoff', `Review throughput, blocked work and lead/content KPIs for ${client.name} campaign.`, 'Low');
      if (!want.length) { add('researcher', `Research brief: ${task.title}`, task.description || task.title); add('analyst', `Impact check: ${task.title}`, 'Check agency KPIs relevant to this request.', 'Low'); }
      return { ...base, subtasks: want, summary: `Delegated ${want.length} sub-tasks for "${task.title}".`,
        output_markdown: `## Delegation plan — ${task.title}\nClient: **${client.name}** · Markets: **${ctry}**\n\n` + want.map((w, i) => `${i + 1}. **${employeeById[w.agent_id].name}** (${employeeById[w.agent_id].title}) — ${w.title} · _${w.priority}_`).join('\n') + '\n\nI will audit each deliverable and roll results into the ledger and the daily email.' };
    }
    case 'researcher': {
      const rows = countries.map((c, i) => {
        const h = Math.abs(hash(c + client.product));
        return { c, demand: 55 + (h % 40), tariff: (h % 12) + '%', comp: ['Low', 'Medium', 'High'][h % 3], score: 50 + ((h >> 3) % 45) - i };
      }).sort((a, b) => b.score - a.score);
      return { ...base, summary: `Scored ${rows.length} markets for ${client.name}; top pick ${rows[0].c}.`,
        output_markdown: `## Export market selection — ${client.product} (${client.name})\n\n| Market | Import demand index | Avg. tariff | Competition | Fit score |\n|---|---|---|---|---|\n` +
          rows.map((r) => `| ${r.c} | ${r.demand} | ${r.tariff} | ${r.comp} | **${r.score}** |`).join('\n') +
          `\n\n**Recommendation:** enter **${rows[0].c}** first via distributors; use ${rows[1]?.c || rows[0].c} as second market.\n\n_Offline-mode estimate — connect Claude API for sourced research._` };
    }
    case 'leads': {
      const n = numberIn(text, 'lead', 5, 15);
      const country = countries[0];
      const pre = { Germany: ['Nord', 'Rhein', 'Hansa', 'Alpen', 'Elb'], Netherlands: ['Holland', 'Delta', 'Oranje', 'Maas'], 'United Arab Emirates': ['Gulf', 'Al Noor', 'Emirates', 'Falcon'], Poland: ['Wisła', 'Polska', 'Mazur', 'Bałtyk'], Italy: ['Milano', 'Tirreno', 'Lombarda', 'Roma'], Japan: ['Sakura', 'Nihon', 'Kansai', 'Fuji'], 'United Kingdom': ['Thames', 'Albion', 'Pennine', 'Crown'], Denmark: ['Nordic', 'Dansk', 'Øresund'], 'Saudi Arabia': ['Riyadh', 'Najd', 'Al Safa'] }[country] || ['Global', 'Prime', 'Euro', 'Union'];
      const word = client.product.split(' ').find((w) => w.length > 4) || 'Trade';
      const sfx = { Germany: 'Import GmbH', Netherlands: 'Trading B.V.', Poland: 'Sp. z o.o.', Italy: 'Distribuzione S.r.l.', Japan: 'Trading K.K.', 'United Kingdom': 'Wholesale Ltd', Denmark: 'ApS', 'United Arab Emirates': 'General Trading LLC', 'Saudi Arabia': 'Trading Est.' }[country] || 'Trading Ltd';
      const roles = ['Head of Purchasing', 'Category Manager', 'Import Manager', 'CEO / Owner', 'Sourcing Director'];
      const types = ['Importer', 'Distributor', 'Wholesaler', 'Private-label packer', 'Retail chain buyer'];
      const sources = ['Europages directory', 'Kompass database', 'Trade-fair exhibitor list', 'LinkedIn Sales Navigator', 'National importers association'];
      const mids = [word[0].toUpperCase() + word.slice(1), 'Food & Fibre', 'Naturkost', 'Select', 'Supply', 'Sourcing', 'Partners', 'Commodities', 'Home', 'Market'];
      const taken = new Set(db.leads.map((l) => l.company));
      const leads = Array.from({ length: n }, (_, i) => {
        let name; let k = 0;
        do { name = `${pick(pre, seed + i + k)} ${pick(mids, (seed >> 2) + i * 3 + k * 7)} ${sfx}`; k++; } while (taken.has(name) && k < 40);
        taken.add(name);
        return { company: name, contact_role: pick(roles, seed + i * 3), country,
          industry: `${pick(types, seed + i * 7)} — ${client.product}`, website: '', score: 60 + (Math.abs(seed + i * 13) % 38), source: `${pick(sources, seed + i * 5)} (offline sim)` };
      });
      return { ...base, leads, summary: `Generated ${n} buyer leads in ${country} for ${client.name}.`,
        output_markdown: `## ${n} buyer leads — ${client.name} → ${country}\n\n| # | Company | Contact role | Type | Score | Source |\n|---|---|---|---|---|---|\n` + leads.map((l, i) => `| ${i + 1} | ${l.company} | ${l.contact_role} | ${l.industry.split(' — ')[0]} | ${l.score} | ${l.source} |`).join('\n') + '\n\nHanded to Outreach for sequencing.' };
    }
    case 'outreach': {
      const country = countries[0];
      const targets = db.leads.filter((l) => l.country === country).slice(-5);
      return { ...base, summary: `3-step sequence for ${targets.length || 'new'} ${country} leads of ${client.name}.`,
        output_markdown: `## Outreach sequence — ${client.name} → ${country}\n**Leads in sequence:** ${targets.map((l) => l.company).join(', ') || 'next lead batch'}\n\n` +
          `**Email 1 — Day 0** · Subject: _${client.product} supplier from ${client.origin} for ${country}_\n> Hello {{first_name}}, we produce ${client.product} in ${client.origin} and already ship to buyers who need stable quality and documents in order. Could I send our spec sheet and an FOB quote?\n\n` +
          `**Email 2 — Day 4** · Subject: _Samples + certificates_\n> Following up — we can dispatch free samples this week and share all certificates up front.\n\n` +
          `**LinkedIn DM — Day 6**\n> Hi {{first_name}}, saw you buy ${client.product.split(' ')[0]} for the ${country} market — open to a 15-min call?\n\n**Email 3 — Day 10** · Break-up email with a one-line value reminder.` };
    }
    case 'content': {
      const n = numberIn(text, 'post', 2, 6);
      const platformMatch = text.match(/linkedin|facebook|instagram|twitter|\bx\b|blog|telegram/i);
      const platform = platformMatch ? { x: 'X (Twitter)', twitter: 'X (Twitter)' }[platformMatch[0].toLowerCase()] || platformMatch[0][0].toUpperCase() + platformMatch[0].slice(1).toLowerCase() : 'LinkedIn';
      const platformName = platform === 'Linkedin' ? 'LinkedIn' : platform;
      const angles = ['Why foreign buyers switch suppliers', 'Behind the scenes: quality control', 'Certificates ready before you ask', '3 numbers every importer checks', 'From our field to your warehouse', 'Customer story: first container shipped'];
      const posts = Array.from({ length: n }, (_, i) => {
        const angle = pick(angles, seed + i);
        return { platform: platformName, title: `${angle} — ${client.name}`,
          body: `${angle}.\n\n${client.name} produces ${client.product} in ${client.origin}. Buyers in ${countries.join(', ')} tell us the same three things matter: consistent specs, complete export documents, and predictable lead times.\n\nThat is exactly what we built our export process around. 📦\n\nLooking for a reliable supplier? DM us for the spec sheet and an FOB quote.\n\n#export #B2B #${client.product.split(' ')[0]} #sourcing` };
      });
      return { ...base, posts, summary: `Published ${n} ${platformName} post(s) for ${client.name}.`,
        output_markdown: `## ${n} ${platformName} post(s) — ${client.name}\n\n` + posts.map((p, i) => `### ${i + 1}. ${p.title}\n${p.body}`).join('\n\n') };
    }
    case 'compliance': {
      const country = countries[0];
      const p = client.product.toLowerCase();
      const hs = /buckwheat/.test(p) ? '1008.10 (buckwheat)' : /wool|knit/.test(p) ? '6110.11 (jerseys/pullovers, of wool)' : /timber|wood/.test(p) ? '4407.11 (sawn coniferous wood)' : '— (classify with broker)';
      const eu = ['Germany', 'Netherlands', 'Poland', 'Italy', 'Denmark', 'France', 'Spain', 'Austria', 'Belgium', 'Sweden', 'Finland', 'Latvia', 'Lithuania', 'Estonia', 'Czech Republic', 'Romania'].includes(country);
      const certs = [/buckwheat|flax|organic/.test(p) && 'Phytosanitary certificate', /organic/.test(p) && (eu ? 'EU organic COI via TRACES NT' : 'Organic certificate (destination-recognised)'), /timber/.test(p) && 'ISPM-15 / FSC chain-of-custody', /wool/.test(p) && 'Textile fibre-composition label', 'Certificate of origin (CT-1 / EUR.1 where applicable)', 'Commercial invoice + packing list'].filter(Boolean);
      return { ...base, summary: `Compliance pack for ${client.product} → ${country}.`,
        output_markdown: `## Compliance pack — ${client.product} (${client.origin} → ${country})\n- **HS code:** ${hs}\n- **Regime:** ${eu ? 'EU Common Customs Tariff + EU food/product law' : `${country} national tariff`}\n- **Certificates:** ${certs.join('; ')}\n- **Labelling:** language of ${country}, importer address, lot number\n- **Risks:** document mismatch between invoice and certificate quantities is the #1 cause of holds — check before dispatch.\n\n_Offline-mode summary — verify duty rate on ${eu ? 'EU Access2Markets' : 'the destination customs portal'}._` };
    }
    case 'pricing': {
      const m = text.match(/(\d+(?:\.\d+)?)\s*(?:\$|usd|eur|€)|(?:\$|usd|eur|€)\s*(\d+(?:\.\d+)?)/i);
      const exw = Number(m?.[1] || m?.[2] || 1);
      const country = countries[0];
      const fob = +(exw * 1.08).toFixed(2); const cif = +(fob * 1.12).toFixed(2); const dap = +(cif * 1.06).toFixed(2);
      return { ...base, summary: `Incoterms ladder for ${client.name} → ${country}: EXW ${exw} → DAP ${dap}.`,
        output_markdown: `## Export quote — ${client.name} → ${country}\n| Incoterm | Price / unit (USD) | Includes |\n|---|---|---|\n| EXW | ${exw.toFixed(2)} | goods at factory |\n| FOB | ${fob} | + inland freight, export clearance |\n| CIF | ${cif} | + ocean freight, insurance |\n| DAP | ${dap} | + destination delivery (duty unpaid) |\n\nRecommended quote: **FOB ${fob}** with 25% margin target. Offline-mode multipliers — replace with live freight rates.` };
    }
    case 'analyst': {
      const s = agencyStats();
      const top = Object.entries(s.perAgent).sort((a, b) => b[1].completedWeek - a[1].completedWeek)[0];
      return { ...base, summary: `KPI report: ${s.today.completed} done today, ${s.totals.blocked} blocked, ${s.today.leads} leads, ${s.today.posts} posts.`,
        output_markdown: `## Agency KPI report — ${dayKey()}\n- Tasks total: **${s.totals.all}** (running ${s.totals.inProgress}, queued ${s.totals.queued}, blocked ${s.totals.blocked}, completed ${s.totals.completed})\n- Completed today: **${s.today.completed}** · Leads today: **${s.today.leads}** · Posts today: **${s.today.posts}**\n- Avg completion time: **${s.avgCompletionMin} min**\n- Top performer this week: **${employeeById[top[0]].name}** (${top[1].completedWeek} tasks)\n\n**Bottlenecks:** ${s.totals.blocked ? db.tasks.filter((t) => t.status === 'Blocked').map((t) => `${t.id} (${employeeById[t.agentId].name}): ${t.blockedReason}`).join('; ') : 'none — flow is healthy.'}` };
    }
    default:
      return { ...base, summary: 'Done.', output_markdown: `Completed: ${task.title}` };
  }
}

// ---------------------------------------------------------------- execution
async function perform(emp, task) {
  setStatus(task, 'In Progress', { note: `${emp.name} picked up the task` });
  const started = Date.now();
  try {
    const blocker = precheck(emp, task);
    let result;
    if (blocker) result = { status: 'blocked', blocked_reason: blocker };
    else if (llmEnabled()) {
      try { result = await llmWork(emp, task); task.engine = 'claude'; }
      catch (e) { console.error(`[agent ${emp.id}] LLM failed, using offline generator:`, e.message); result = offlineWork(emp, task); task.engine = 'offline (LLM error)'; }
    } else { result = offlineWork(emp, task); task.engine = 'offline'; }

    // Let the "In Progress" state be visible on the live board.
    const minMs = config.workMinMs + Math.abs(hash(task.id)) % Math.max(1, config.workMaxMs - config.workMinMs);
    const wait = minMs - (Date.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));

    if (result.status === 'blocked') {
      setStatus(task, 'Blocked', { blockedReason: result.blocked_reason || 'Missing input' });
      return;
    }
    const client = detectClient(`${task.title} ${task.description}`);
    for (const l of result.leads || []) {
      const lead = { id: nextId('lead', 'L'), createdAt: new Date().toISOString(), company: l.company, contactRole: l.contact_role, country: l.country,
        industry: l.industry, website: l.website, score: Math.round(l.score), source: l.source, status: 'New', client: client?.name || '', taskId: task.id };
      db.leads.push(lead); sheets.appendLead(lead); emit('lead', lead);
    }
    for (const p of result.posts || []) {
      const id = nextId('post', 'P');
      const post = { id, publishedAt: new Date().toISOString(), platform: p.platform, title: p.title, body: p.body, link: `${config.publicUrl}/posts/${id}`, client: client?.name || '', taskId: task.id };
      db.posts.push(post); sheets.appendPost(post); emit('post', post);
    }
    const created = [];
    for (const s of result.subtasks || []) {
      created.push(createTask({ title: s.title, description: s.description, agentId: s.agent_id, priority: s.priority, deadline: task.deadline, assignedBy: `${employeeById.pm.name} (PM)`, parentId: task.id }));
    }
    let output = result.output_markdown || result.summary;
    if (created.length) output += `\n\n**Sub-tasks created:** ${created.map((c) => `${c.id} → ${employeeById[c.agentId].name}`).join(', ')}`;
    setStatus(task, 'Completed', { output, summary: result.summary });
    if (task.parentId) auditParent(task.parentId);
  } catch (e) {
    console.error(`[agent ${emp.id}]`, e);
    setStatus(task, 'Blocked', { blockedReason: `Internal error: ${e.message}` });
  }
}

// PM audit: when every sub-task of a PM task is completed, PM appends an audit note.
function auditParent(parentId) {
  const parent = db.tasks.find((t) => t.id === parentId);
  if (!parent) return;
  const kids = db.tasks.filter((t) => t.parentId === parentId);
  if (kids.length && kids.every((k) => k.status === 'Completed') && !parent.audited) {
    parent.audited = true;
    parent.output += `\n\n### ✅ PM audit (${new Date().toLocaleString()})\nAll ${kids.length} sub-tasks delivered:\n` + kids.map((k) => `- ${k.id} ${employeeById[k.agentId].name}: ${k.summary || k.title}`).join('\n');
    parent.events.push({ at: new Date().toISOString(), status: 'Completed', note: 'PM audit: all sub-tasks completed' });
    save(); emit('task', parent);
  }
}

const busy = new Set();
function tick() {
  for (const emp of employees) {
    if (busy.has(emp.id)) continue;
    const next = db.tasks.filter((t) => t.agentId === emp.id && t.status === 'Queued')
      .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.createdAt.localeCompare(b.createdAt))[0];
    if (!next) continue;
    busy.add(emp.id);
    perform(emp, next).finally(() => busy.delete(emp.id));
  }
}

export function startWorkers() {
  // Recover tasks interrupted by a restart.
  for (const t of db.tasks) if (t.status === 'In Progress') setStatus(t, 'Queued', { note: 'Re-queued after restart' });
  setInterval(tick, 2000);
  tick();
}

export const isBusy = (id) => busy.has(id);

// ---------------------------------------------------------------- autopilot: PM's daily routine
export function runDailyPlan(force = false) {
  const today = dayKey();
  const alreadyPlanned = db.tasks.some((t) => /autopilot/.test(t.assignedBy) && dayKey(new Date(t.createdAt)) === today);
  if (!force && (db.meta.lastPlan === today || alreadyPlanned)) return [];
  db.meta.lastPlan = today; save();
  const dayIdx = Math.floor(Date.now() / 864e5);
  const c = clients[dayIdx % clients.length];
  const c2 = clients[(dayIdx + 1) % clients.length];
  const by = `${employeeById.pm.name} (PM autopilot)`;
  const plan = [
    ['researcher', `Market scan: ${c.product} demand in ${c.targets.join(', ')}`, `Weekly market selection refresh for ${c.name}.`, 'Medium'],
    ['leads', `Find 6 buyer leads in ${c.targets[0]} for ${c.name}`, `Importers/distributors of ${c.product} in ${c.targets[0]}.`, 'High'],
    ['content', `Publish 2 LinkedIn posts for ${c2.name}`, `Position ${c2.name} (${c2.product}) for buyers in ${c2.targets.join(', ')}.`, 'Medium'],
    ['compliance', `Compliance pack: ${c2.product} to ${c2.targets[1]}`, `HS code, duties, certificates for ${c2.name} → ${c2.targets[1]}.`, 'Medium'],
    ['pricing', `Export quote ladder for ${c.name} → ${c.targets[0]}`, `Client has not yet confirmed unit cost; build ladder once received.`, 'High'],
    ['outreach', `Outreach sequence for ${c.name} leads in ${c.targets[0]}`, `Sequence for the newest ${c.targets[0]} leads.`, 'Medium'],
    ['analyst', 'Daily KPI & bottleneck report', 'Analyse live ledger data and flag bottlenecks.', 'Low'],
  ];
  const created = plan.map(([agentId, title, description, priority]) => createTask({ agentId, title, description, priority, assignedBy: by, deadline: today }));
  console.log(`[autopilot] PM created ${created.length} routine tasks for ${today}`);
  return created;
}

export { specialists };
