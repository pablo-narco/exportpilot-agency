// The autonomous workforce: a worker loop that lets each of the 8 employees pick up
// its queued tasks, work on them (Claude API, or open public data without a key), and update status.
import { z } from 'zod';
import { config, agency, clients, employees, employeeById, specialists, dayKey } from './config.js';
import { db, save, emit, nextId } from './db.js';
import { createTask, setStatus } from './tasks.js';
import { sheets } from './sheets.js';
import { llmEnabled, structured } from './llm.js';
import { agencyStats } from './reports.js';
import { checkEmail, kitHabits } from './kits.js';
import { importProfile, marketScore, findBuyers, buyersMeta, usdRate, eurUsd, EU, usd } from './sources.js';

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
  const m = text.match(new RegExp(`(\\d+)\\s*(?:new\\s+)?(?:\\w+\\s+)?(?:${word})`, 'i'));
  return Math.min(max, m ? Number(m[1]) : def);
};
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
Working habits from your starting kit (ignore its file paths, schedules and product specifics):
${kitHabits(emp.id)}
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

// ---------------------------------------------------------------- open-data work (no LLM key needed)
// Every figure comes from a public source or from the live ledger. Anything that is an assumption is labelled as one.
const the = (c) => (/^(United|Netherlands|Czech)/.test(c) ? `the ${c}` : c);
const pct = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
const hsIn = (text, client) => text.match(/\bHS\s*(?:code)?\s*:?\s*(\d{4,6})\b/i)?.[1] || client?.hs;
const blocked = (reason) => ({ status: 'blocked', blocked_reason: reason });
const comtradeLink = (p) => `[UN Comtrade, HS ${p.hs}, ${p.year}](https://comtradeplus.un.org/)`;

async function openDataWork(emp, task) {
  const text = `${task.title} ${task.description}`;
  const client = detectClient(text);
  const named = detectCountries(text);
  const countries = named.length ? named : detectCountries((client?.targets || []).join(' '));
  const country = countries[0];
  const base = { status: 'completed', blocked_reason: '', leads: [], posts: [], subtasks: [] };
  const needClient = () => blocked(`I cannot tell which client this is for. Please name one: ${clients.map((c) => c.name).join(', ')}.`);

  switch (emp.id) {
    case 'pm': {
      const t = text.toLowerCase();
      const c = client || clients[0];
      const ctry = countries.length ? countries : detectCountries(c.targets.join(' '));
      const want = [];
      const add = (agent_id, title, description, priority = task.priority) => want.push({ agent_id, title, description: `${description}\n\nBoss brief: ${task.title}. ${task.description}`.trim(), priority });
      const broad = /launch|campaign|\benter\b|expand|export plan|go.to.market|new market|full/.test(t);
      if (broad || /market|research|countr/.test(t)) add('researcher', `Market selection: ${c.product} → ${ctry.join(', ')}`, `Compare import demand in ${ctry.join(', ')} for ${c.name}.`);
      if (broad || /complian|hs code|certif|document|customs/.test(t)) add('compliance', `Compliance pack: ${c.product} to ${ctry[0]}`, `Documents and certificates for ${c.name}, ${c.origin} → ${ctry[0]}.`);
      if (broad || /price|quote|incoterm|cost/.test(t)) add('pricing', `Export quote ladder for ${c.name} → ${ctry[0]}`, `EXW / FOB / CIF / DAP ladder for ${c.product} to ${ctry[0]}.`);
      if (broad || /lead|buyer|distribut|importer|sales/.test(t)) add('leads', `Find 6 buyer leads in ${ctry[0]} for ${c.name}`, `Wholesalers and distributors for ${c.product} in ${ctry[0]}.`);
      if (broad || /outreach|email|sequence|meeting/.test(t)) add('outreach', `Outreach sequence for ${c.name} leads in ${ctry[0]}`, `First-touch emails to the newest ${ctry[0]} leads of ${c.name}.`);
      if (broad || /content|\bposts?\b|linkedin|catalog/.test(t)) add('content', `2 LinkedIn posts for ${c.name}`, `Posts for buyers of ${c.product} in ${ctry[0]}.`);
      if (broad || /kpi|report|performance|bottleneck/.test(t)) add('analyst', `KPI review: ${c.name} in ${ctry[0]}`, 'Throughput, blocked work, leads and content.', 'Low');
      if (!want.length) return blocked('I could not turn this into work for the team. Tell me the client, the market and what you want: research, compliance, pricing, leads, outreach, posts or a KPI report.');
      return { ...base, subtasks: want, summary: `Delegated ${want.length} sub-tasks for "${task.title}".`,
        output_markdown: `## Delegation plan: ${task.title}\nClient: **${c.name}** · Markets: **${ctry.join(', ')}**\n\n` + want.map((w, i) => `${i + 1}. **${employeeById[w.agent_id].name}** (${employeeById[w.agent_id].title}): ${w.title} · _${w.priority}_`).join('\n') + '\n\nOutreach waits for the leads, and the KPI review waits for everyone. I audit the results when all sub-tasks are done.' };
    }
    case 'researcher': {
      const hs = hsIn(text, client);
      if (!hs) return needClient();
      if (!countries.length) return blocked('Please name at least one target country to research.');
      const found = [];
      for (const c of countries.slice(0, 5)) { const p = await importProfile(c, hs); if (p) found.push({ ...p, score: marketScore(p) }); }
      if (!found.length) return blocked(`UN Comtrade has no import figures for HS ${hs} in ${countries.join(', ')}. Try another country or HS code.`);
      found.sort((a, b) => b.score - a.score);
      const missing = countries.slice(0, 5).filter((c) => !found.some((f) => f.country === c));
      const top = found[0];
      return { ...base, summary: `Compared ${found.length} markets on UN trade data; best fit ${top.country} (${usd(top.value)} imported in ${top.year}).`,
        output_markdown: `## Market selection: ${client ? `${client.product} (${client.name})` : `HS ${hs}`}\n\n| Market | Imports | Year | Change on prior year | Largest suppliers | Score |\n|---|---|---|---|---|---|\n` +
          found.map((p) => `| ${p.country} | ${usd(p.value)} | ${p.year} | ${p.growth === null ? 'n/a' : pct(p.growth)} | ${p.suppliers.map((s) => `${s.name} ${Math.round(s.share * 100)}%`).join(', ')} | **${p.score}** |`).join('\n') +
          `\n\n**Recommendation:** start with **${top.country}**. It imported ${usd(top.value)} in ${top.year}${top.growth === null ? '' : `, ${pct(top.growth)} on the year before`}, and the largest supplier (${top.suppliers[0]?.name || 'n/a'}) holds ${Math.round((top.suppliers[0]?.share || 0) * 100)}%.\n\n` +
          (missing.length ? `No published figures for: ${missing.join(', ')}.\n\n` : '') +
          `**How the score works (0-100):** market size up to 50, growth up to 25, and up to 25 when no single supplier dominates.\n\n**Source:** ${comtradeLink(top)}${found.some((f) => !f.live) ? ' (saved copy; the live service did not answer)' : ', read live'}. HS ${hs} is a heading, so it also covers related products.` };
    }
    case 'leads': {
      if (!client) return needClient();
      const n = numberIn(text, 'lead|buyer|distribut|importer|wholesaler', 5, 15);
      const rows = findBuyers(country, client.segment, n, new Set(db.leads.map((l) => l.company)));
      if (!rows.length) return blocked(`I have no unused companies for ${client.product} in ${country}. Please give me another country, for example ${client.targets.filter((c) => c !== country).join(' or ')}.`);
      const leads = rows.map((b) => ({ company: b.name, contact_role: 'Purchasing (to identify)', country, industry: b.kind || client.segment, website: b.website, score: b.score, source: `OpenStreetMap ${b.osm}`, phone: b.phone, city: b.city }));
      return { ...base, leads, summary: `Found ${leads.length} real companies in ${country} for ${client.name}.`,
        output_markdown: `## ${leads.length} buyer leads: ${client.name} → ${country}\n\n| # | Company | Type | City | Website | Phone | Score |\n|---|---|---|---|---|---|---|\n` +
          rows.map((b, i) => `| ${i + 1} | [${b.name}](https://www.openstreetmap.org/${b.osm}) | ${b.kind || '-'} | ${b.city || '-'} | ${b.website ? `[site](${/^https?:/.test(b.website) ? b.website : 'https://' + b.website})` : '-'} | ${b.phone || '-'} | ${b.score} |`).join('\n') +
          (rows.length < n ? `\n\nYou asked for ${n}. Only ${rows.length} unused companies are on record for this market.` : '') +
          `\n\n**How the score works (0-100):** wholesale or trade business 40 (other shop 20), website 30, phone 20, city 10. It measures how easy the company is to reach, not whether it wants to buy.\n\n**Source:** ${buyersMeta.source}, copy of ${buyersMeta.fetched}. Check each company before contacting it.` };
    }
    case 'outreach': {
      if (!client) return needClient();
      const targets = db.leads.filter((l) => l.client === client.name && (!named.length || named.includes(l.country)) && l.status === 'New').slice(-6);
      if (!targets.length) return blocked(`There are no new leads for ${client.name}${named.length ? ` in ${named.join(', ')}` : ''}. Assign the Lead Hunter first, then re-queue me.`);
      const place = targets[0].country;
      const p = client.hs ? await importProfile(place, client.hs).catch(() => null) : null;
      const mail = (l) => `Hello,\n\nI am writing on behalf of ${client.name}, a producer of ${client.product} in ${client.origin}. ${l.company} is listed as a ${l.industry} business${l.city ? ` in ${l.city}` : ''}, so I thought this might be relevant to you.\n\nMay I send the purchasing team a spec sheet and an FOB price?\n\nAria Novak, ExportPilot AI`;
      // The company's own name is not ours to rewrite, so the checker reads the text around it.
      const problems = checkEmail(targets.map((l) => mail({ ...l, company: 'Your company', city: '' })).join('\n\n'));
      if (problems?.length) return blocked(`The copy check stopped these drafts: ${problems[0]}`);
      for (const l of targets) { l.status = 'Outreach drafted'; sheets.updateLead(l); emit('lead', l); }
      save();
      return { ...base, summary: `Drafted first emails for ${targets.length} ${place} leads of ${client.name}, plus 2 follow-ups.`,
        output_markdown: `## Outreach drafts: ${client.name} → ${place}\nNothing has been sent. Each draft waits for the Boss.${problems ? ' The texts passed the copy check of the ai-employees Sales kit.' : ''}\n\n` +
          targets.map((l) => `### ${l.company}\n**Subject:** ${client.product} from ${client.origin}: spec sheet?\n\n${mail(l).split('\n').map((x) => `> ${x}`.trimEnd()).join('\n')}`).join('\n\n') +
          `\n\n### Follow-up 1 (day 4)\n> Would samples help you decide? Tell me the quantity and the delivery address.\n\n### Follow-up 2 (day 10)\n> Should I close this, or come back next season?${p ? `\n\n**Talking point:** ${place} imported ${usd(p.value)} under HS ${p.hs} in ${p.year} (${comtradeLink(p)}).` : ''}` };
    }
    case 'content': {
      const n = numberIn(text, 'posts?', 2, 6);
      const platform = /facebook/i.test(text) ? 'Facebook' : /instagram/i.test(text) ? 'Instagram' : /telegram/i.test(text) ? 'Telegram' : /\bblog\b/i.test(text) ? 'Blog' : 'LinkedIn';
      const who = client?.name || agency.name;
      const done = db.posts.filter((p) => p.client === (client?.name || '')).length;
      let ideas;
      if (client) {
        const list = [];
        for (const c of countries.slice(0, 3)) { const p = await importProfile(c, client.hs).catch(() => null); if (p) list.push(p); }
        ideas = list.flatMap((p) => [
          [`${p.country} imported ${usd(p.value)} in this category in ${p.year}`, `${p.country} imported ${usd(p.value)} of goods under HS ${p.hs} in ${p.year}${p.growth === null ? '' : `, ${pct(p.growth)} on the year before`}.\n\n${client.name} makes ${client.product} in ${client.origin} and is looking for distributors there.\n\nBuying in this category? Ask us for the spec sheet.\n\nSource: UN Comtrade.`],
          [`Who supplies ${the(p.country)} today? ${client.name} looked it up`, `Largest suppliers to ${the(p.country)} under HS ${p.hs} in ${p.year}:\n\n${p.suppliers.map((s, i) => `${i + 1}. ${s.name}: ${Math.round(s.share * 100)}%`).join('\n')}\n\nIf you want a second source, ${client.name} offers ${client.product} from ${client.origin}.\n\nSource: UN Comtrade.`],
        ]);
        ideas.push(
          [`Five things to ask a new supplier of ${client.product}`, `Before a first order, ask for:\n\n1. A written specification\n2. Samples from current production\n3. The certificate of origin\n4. The Incoterm and the named place\n5. Lead time in writing\n\n${client.name} is ready to answer all five.`],
          [`EXW, FOB or DAP: which quote should you ask ${client.name} for?`, `EXW: you collect at the factory and handle everything after that.\nFOB: the seller clears export and loads the vessel.\nDAP: the seller delivers to your door and you pay import duty.\n\nNew to importing? DAP is the easiest to compare with a local price.`],
        );
      } else {
        ideas = [
          ['Your product is ready to export. Is your paperwork?', 'Small manufacturers often have the product but no export department.\n\nExportPilot AI gives them one: market research, buyer leads, compliance checklists, quotes and outreach drafts, run by one project manager and seven AI specialists.'],
          ['What happens after you give ExportPilot AI one goal', 'You write one sentence, such as "launch in Germany".\n\nThe project manager splits it into tasks for research, compliance, pricing, leads, outreach and content. You watch each task move on a live board, and you approve every message before it goes out.'],
          ['Pick your first export market with data', 'Our market researcher compares countries on UN trade statistics: how much they import, whether demand is growing, and whether one supplier dominates.\n\nYou get a ranked table with the source, and the scoring rule is written under it.'],
          ['An AI team that tells you when it is stuck', 'No unit cost? Our pricing analyst does not guess. The task is marked Blocked with the reason, and it continues when you add the number.'],
          ['One ledger for the whole export project', 'Every task, lead and post goes into one Google Sheet. The dashboard, the chat and the daily email all read the same numbers.'],
          ['Four prices for one product', 'EXW, FOB, CIF and DAP answer different questions from a buyer. Our deal desk prepares all four from your unit cost, with every assumption listed.'],
        ];
      }
      const posts = Array.from({ length: n }, (_, i) => ideas[(done + i) % ideas.length]).map(([title, body]) => ({ platform, title, body }));
      return { ...base, posts, summary: `Published ${n} ${platform} post${n === 1 ? '' : 's'} for ${who} on the Content Hub.`,
        output_markdown: `## ${n} ${platform} post${n === 1 ? '' : 's'}: ${who}\nPublished on our Content Hub. Each page has a share button for LinkedIn, so the last click on a social network stays with the Boss.\n\n` + posts.map((p, i) => `### ${i + 1}. ${p.title}\n${p.body}`).join('\n\n') };
    }
    case 'compliance': {
      if (!client) return needClient();
      const fromEU = EU.includes(client.origin); const toEU = EU.includes(country);
      const inside = fromEU && toEU;
      const food = client.segment === 'food'; const wood = client.segment === 'timber'; const textile = client.segment === 'textile';
      const docs = [
        'Commercial invoice and packing list',
        inside ? 'CMR waybill (proof of transport for VAT-exempt intra-EU supply)' : 'Transport document (CMR, bill of lading or air waybill)',
        !inside && 'Export declaration in the country of origin',
        !inside && 'Certificate of origin from the chamber of commerce',
        food && !inside && 'Phytosanitary certificate from the plant-protection authority',
        food && toEU && 'Organic goods: Certificate of Inspection (COI) issued in TRACES before dispatch',
        food && !toEU && `Organic claim: check that ${country} recognises your organic certificate`,
        textile && 'Fibre-composition label in the language of the destination',
        wood && 'ISPM 15 mark on wooden packaging',
        wood && toEU && 'EU deforestation rules (EUDR): check the current start date and your due-diligence duties',
        wood && !toEU && 'Proof of legal harvest, which many buyers ask for',
      ].filter(Boolean);
      const portal = toEU ? ['Access2Markets', 'https://trade.ec.europa.eu/access-to-markets/'] : { 'United Kingdom': ['UK Trade Tariff', 'https://www.trade-tariff.service.gov.uk/'], Japan: ['Japan Customs tariff', 'https://www.customs.go.jp/english/tariff/'], 'United Arab Emirates': ['Dubai Customs', 'https://www.dubaicustoms.gov.ae/'], 'Saudi Arabia': ['ZATCA customs', 'https://zatca.gov.sa/en/'] }[country] || ['Market Access Map', 'https://www.macmap.org/'];
      return { ...base, summary: `Document checklist for ${client.product}, ${client.origin} → ${country} (${docs.length} items).`,
        output_markdown: `## Compliance pack: ${client.product}, ${client.origin} → ${country}\n- **HS heading to start from:** ${client.hs}. Confirm the full code with a customs broker.\n- **Route:** ${inside ? 'sale inside the EU single market, so there is no customs duty or customs declaration' : `export from ${client.origin}, customs import into ${country}`}\n- **Duty rate:** ${inside ? 'none between EU countries' : `look up the full code in [${portal[0]}](${portal[1]})`}\n\n### Documents\n${docs.map((d) => `- [ ] ${d}`).join('\n')}\n\n### Check before dispatch\nQuantities, weights and product names must match on the invoice, packing list and certificates.\n\n_Working checklist, not legal advice. A licensed broker should confirm it before the first shipment._` };
    }
    case 'pricing': {
      const num = (re) => { const m = text.match(re); return m ? Number(m[1].replace(',', '.')) : null; };
      const eur = /€|\beur\b/i.test(text);
      let cost = num(/(?:\$|€|usd|eur|cost|price)\s*(?:of|is|:|=)?\s*(?:\$|€)?\s*(\d+(?:[.,]\d+)?)/i) ?? num(/(\d+(?:[.,]\d+)?)\s*(?:\$|€|usd|eur)/i);
      if (!cost) return blocked(precheck(emp, { title: '', description: '' }));
      let note = '';
      if (eur) { const r = await eurUsd(); if (!r) return blocked('The exchange-rate service did not answer, so I cannot convert EUR to USD. Re-queue me in a minute.'); note = `Cost converted from €${cost} at ${r} USD/EUR. `; cost *= r; }
      const a = { margin: num(/margin\s*(?:of|is|:)?\s*(\d+(?:[.,]\d+)?)\s*%/i) ?? 20, inland: num(/inland\s*(?:of|is|:)?\s*(\d+(?:[.,]\d+)?)\s*%/i) ?? 5, freight: num(/freight\s*(?:of|is|:)?\s*(\d+(?:[.,]\d+)?)\s*%/i) ?? 10, insurance: 0.5, delivery: num(/delivery\s*(?:of|is|:)?\s*(\d+(?:[.,]\d+)?)\s*%/i) ?? 5 };
      const exw = cost * (1 + a.margin / 100); const fob = exw * (1 + a.inland / 100); const cif = fob * (1 + (a.freight + a.insurance) / 100); const dap = cif * (1 + a.delivery / 100);
      const fx = country ? await usdRate(country) : null;
      const unit = text.match(/(?:\d|usd|eur|\$|€)\s*(?:\/|per )\s*([a-zа-я0-9³]+)/i)?.[1] || 'unit';
      const row = (k, v, inc) => `| ${k} | $${v.toFixed(2)} |${fx ? ` ${(v * fx.rate).toFixed(2)} |` : ''} ${inc} |`;
      return { ...base, summary: `Quote ladder${client ? ` for ${client.name}` : ''}${country ? ` → ${country}` : ''}: EXW $${exw.toFixed(2)} to DAP $${dap.toFixed(2)} per ${unit}.`,
        output_markdown: `## Export quote${client ? `: ${client.name}` : ''}${country ? ` → ${country}` : ''}\nUnit cost: **$${cost.toFixed(2)} per ${unit}**. ${note}\n\n| Incoterm | Price |${fx ? ` In ${fx.cur} |` : ''} Adds |\n|---|---|${fx ? '---|' : ''}---|\n${row('EXW', exw, `${a.margin}% margin`)}\n${row('FOB', fob, 'inland freight, export clearance')}\n${row('CIF', cif, 'main freight, insurance')}\n${row('DAP', dap, 'delivery to the buyer, import duty not included')}\n\n**Assumptions, to replace with real offers:** margin ${a.margin}%, inland ${a.inland}%, freight ${a.freight}%, insurance ${a.insurance}%, destination delivery ${a.delivery}%. Write for example "freight 8%" in the task to change one.${fx ? `\n\n**Exchange rate:** 1 USD = ${fx.rate} ${fx.cur} (${fx.date}).` : ''}` };
    }
    case 'analyst': {
      const s = agencyStats();
      const rank = Object.values(s.perAgent).sort((x, y) => y.completedWeek - x.completedWeek);
      const stuck = db.tasks.filter((t) => t.status === 'Blocked');
      const late = db.tasks.filter((t) => t.status !== 'Completed' && t.deadline && t.deadline < s.date);
      return { ...base, summary: `KPI report: ${s.today.completed} done today, ${s.totals.blocked} blocked, ${s.today.leads} leads, ${s.today.posts} posts.`,
        output_markdown: `## Agency KPI report, ${s.date}\n| Metric | Today | Last 7 days |\n|---|---|---|\n| Tasks completed | ${s.today.completed} | ${s.week.completed} |\n| Leads | ${s.today.leads} | ${s.week.leads} |\n| Posts | ${s.today.posts} | ${s.week.posts} |\n\nAverage completion time: **${s.avgCompletionMin} min**. Top performer this week: **${rank[0].completedWeek ? `${rank[0].name} (${rank[0].completedWeek} tasks)` : 'nobody yet'}**.\n\n### Bottlenecks\n${stuck.length ? stuck.map((t) => `- **${t.id}** ${employeeById[t.agentId].name}: ${t.blockedReason}`).join('\n') : 'No blocked tasks.'}\n\n### Overdue\n${late.length ? late.map((t) => `- **${t.id}** ${t.title} (due ${t.deadline})`).join('\n') : 'Nothing is overdue.'}` };
    }
    default: return blocked('Unknown role.');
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
      catch (e) { console.error(`[agent ${emp.id}] Claude failed, using open data:`, e.message); result = await openDataWork(emp, task); task.engine = 'open data (Claude error)'; }
    } else { result = await openDataWork(emp, task); task.engine = 'open data'; }

    // Keep "In Progress" on the live board long enough to be seen.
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
        industry: l.industry, website: l.website, score: Math.round(l.score), source: l.source, phone: l.phone || '', city: l.city || '', status: 'New', client: client?.name || '', taskId: task.id };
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
    setStatus(task, 'Blocked', { blockedReason: `A data source failed: ${e.message}. Press “Unblock & re-queue” to try again.` });
  }
}

// PM audit: when every sub-task of a PM task is completed, PM appends an audit note.
function auditParent(parentId) {
  const parent = db.tasks.find((t) => t.id === parentId);
  if (!parent) return;
  const kids = db.tasks.filter((t) => t.parentId === parentId);
  if (kids.length && kids.every((k) => k.status === 'Completed') && !parent.audited) {
    parent.audited = true;
    parent.output += `\n\n### ✅ PM audit (${new Date().toLocaleString('en-GB')})\nAll ${kids.length} sub-tasks delivered:\n` + kids.map((k) => `- ${k.id} ${employeeById[k.agentId].name}: ${k.summary || k.title}`).join('\n');
    parent.events.push({ at: new Date().toISOString(), status: 'Completed', note: 'PM audit: all sub-tasks completed' });
    save(); emit('task', parent);
  }
}

// Hand-offs: outreach needs the leads first, and the KPI review needs everyone else's results.
const siblings = (t) => db.tasks.filter((x) => x.id !== t.id && (t.parentId ? x.parentId === t.parentId : !x.parentId && /autopilot/.test(t.assignedBy) && x.assignedBy === t.assignedBy && x.deadline === t.deadline));
function waitingFor(t) {
  const needs = { outreach: ['leads'], analyst: ['researcher', 'leads', 'outreach', 'content', 'compliance', 'pricing'] }[t.agentId];
  return Boolean(needs) && siblings(t).some((x) => needs.includes(x.agentId) && ['Queued', 'In Progress'].includes(x.status));
}

const busy = new Set();
function tick() {
  for (const emp of employees) {
    if (busy.has(emp.id)) continue;
    const next = db.tasks.filter((t) => t.agentId === emp.id && t.status === 'Queued')
      .filter((t) => !waitingFor(t))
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
  const market = c.targets[Math.floor(dayIdx / clients.length) % c.targets.length];
  const market2 = c2.targets[Math.floor(dayIdx / clients.length) % c2.targets.length];
  const plan = [
    ['researcher', `Market scan: ${c.product} demand in ${c.targets.join(', ')}`, `Weekly market selection refresh for ${c.name}.`, 'Medium'],
    ['leads', `Find 6 buyer leads in ${market} for ${c.name}`, `Wholesalers and distributors for ${c.product} in ${market}.`, 'High'],
    ['content', `Publish 2 LinkedIn posts for ${c2.name}`, `Position ${c2.name} (${c2.product}) for buyers in ${c2.targets.join(', ')}.`, 'Medium'],
    ['compliance', `Compliance pack: ${c2.product} to ${market2}`, `Documents and certificates for ${c2.name}, ${c2.origin} → ${market2}.`, 'Medium'],
    ['pricing', `Export quote ladder for ${c.name} → ${c.targets[0]}`, `The client has not confirmed the unit cost yet.`, 'High'],
    ['outreach', `Outreach sequence for ${c.name} leads in ${market}`, `First-touch emails to the newest ${market} leads of ${c.name}.`, 'Medium'],
    ['analyst', 'Daily KPI & bottleneck report', 'Analyse live ledger data and flag bottlenecks.', 'Low'],
  ];
  const open = new Set(db.tasks.filter((t) => t.status !== 'Completed').map((t) => t.title));
  const created = plan.filter(([, title]) => !open.has(title)).map(([agentId, title, description, priority]) => createTask({ agentId, title, description, priority, assignedBy: by, deadline: today }));
  console.log(`[autopilot] PM created ${created.length} routine tasks for ${today}`);
  return created;
}

export { specialists };
