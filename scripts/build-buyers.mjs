// Builds src/data/buyers.json: REAL wholesale / trade companies from OpenStreetMap (© OpenStreetMap contributors, ODbL).
// Queried through the public QLever service. Only companies with a website or phone are kept, and the country is
// taken from the address, the phone prefix or the website domain. Every record keeps its OSM id so it can be checked.
// Run: node scripts/build-buyers.mjs
import fs from 'node:fs';
const API = 'https://qlever.dev/api/osm-planet';
const C = { DE: ['Germany', '+49', '.de'], NL: ['Netherlands', '+31', '.nl'], AE: ['United Arab Emirates', '+971', '.ae'], PL: ['Poland', '+48', '.pl'], IT: ['Italy', '+39', '.it'], JP: ['Japan', '+81', '.jp'], GB: ['United Kingdom', '+44', '.uk'], DK: ['Denmark', '+45', '.dk'], SA: ['Saudi Arabia', '+966', '.sa'], FR: ['France', '+33', '.fr'], AT: ['Austria', '+43', '.at'], BE: ['Belgium', '+32', '.be'], CZ: ['Czech Republic', '+420', '.cz'], SE: ['Sweden', '+46', '.se'], CH: ['Switzerland', '+41', '.ch'], ES: ['Spain', '+34', '.es'], TR: ['Turkey', '+90', '.tr'], FI: ['Finland', '+358', '.fi'], NO: ['Norway', '+47', '.no'] };
const K = '<https://www.openstreetmap.org/wiki/Key:';
// [segment, OSM key, value regex, is it a wholesale / trade business]
const Q = [
  ['food', 'wholesale', 'food|supermarket|organic|cereal|grain|bak|fruit|spice', true], ['food', 'shop', '^(health_food|organic)$', false],
  ['textile', 'wholesale', 'textil|cloth|fashion|fabric|garment', true], ['textile', 'shop', '^(wool|fabric|household_linen)$', false],
  ['timber', 'trade', 'timber|wood|joinery', true], ['timber', 'wholesale', 'wood|timber|building|construction', true], ['timber', 'trade', 'building_supplies', true],
];
const parse = (csv) => { const rows = []; let r = [''], q = false; for (let i = 0; i < csv.length; i++) { const c = csv[i]; if (q) { if (c === '"') { if (csv[i + 1] === '"') { r[r.length - 1] += '"'; i++; } else q = false; } else r[r.length - 1] += c; } else if (c === '"') q = true; else if (c === ',') r.push(''); else if (c === '\n') { rows.push(r); r = ['']; } else if (c !== '\r') r[r.length - 1] += c; } return rows.slice(1); };
const country = ({ cc, phone, web }) => {
  if (C[cc]) return C[cc][0];
  if (cc) return null;
  const p = phone.replace(/[^\d+]/g, '').replace(/^00/, '+');
  if (p.startsWith('+')) { const h = Object.values(C).sort((a, b) => b[1].length - a[1].length).find((x) => p.startsWith(x[1])); return h ? h[0] : null; }
  const host = web.replace(/^https?:\/\//, '').split(/[/?#:]/)[0].toLowerCase();
  return Object.values(C).find((x) => host.endsWith(x[2]))?.[0] || null;
};
const db = { source: 'OpenStreetMap contributors (ODbL 1.0)', fetched: new Date().toISOString().slice(0, 10), buyers: {} };
for (const [seg, key, re, wholesale] of Q) {
  const opt = (v, k) => `OPTIONAL { ?s ${K}${k}> ?${v} }`;
  const query = `SELECT ?s ?name ?en ?kind ?w1 ?w2 ?p1 ?p2 ?city ?cityen ?cc WHERE { ?s ${K}${key}> ?kind . ?s ${K}name> ?name . FILTER(REGEX(?kind, "${re}")) ${opt('en', 'name:en')} ${opt('w1', 'website')} ${opt('w2', 'contact:website')} ${opt('p1', 'phone')} ${opt('p2', 'contact:phone')} ${opt('city', 'addr:city')} ${opt('cityen', 'addr:city:en')} ${opt('cc', 'addr:country')} FILTER(BOUND(?w1) || BOUND(?w2) || BOUND(?p1) || BOUND(?p2)) }`;
  const r = await fetch(API, { method: 'POST', body: new URLSearchParams({ query }), headers: { Accept: 'text/csv', 'User-Agent': 'exportpilot-course-project/1.0' }, signal: AbortSignal.timeout(120000) });
  if (!r.ok) { console.log('FAILED', seg, key, r.status, (await r.text()).slice(0, 300)); continue; }
  const rows = parse(await r.text()); let kept = 0;
  for (const [s, name, en, kind, w1, w2, p1, p2, city, cityen, cc] of rows) {
    const web = w1 || w2; const phone = (p1 || p2).split(';')[0].trim();
    const ctry = country({ cc, phone, web }); if (!ctry) continue;
    const list = (db.buyers[`${ctry}|${seg}`] ||= []); const nm = en || name;
    if (list.some((b) => b.name.toLowerCase() === nm.toLowerCase())) continue;
    list.push({ osm: s.replace('https://www.openstreetmap.org/', ''), name: nm, kind: `${kind.split(';')[0].replace(/_/g, ' ')}${key === 'wholesale' ? ' wholesale' : key === 'trade' ? ' trade' : ' shop'}`, website: web.split(';')[0].trim(), phone, city: cityen || city, wholesale }); kept++;
  }
  console.log(seg, key, re, 'rows', rows.length, 'kept', kept);
}
const rank = (b) => b.wholesale * 4 + !!b.website * 3 + !!b.phone * 2 + !!b.city;
for (const k of Object.keys(db.buyers)) db.buyers[k] = db.buyers[k].sort((a, b) => rank(b) - rank(a)).slice(0, 100);
fs.writeFileSync('src/data/buyers.json', JSON.stringify(db));
for (const c of Object.values(C)) console.log(c[0].padEnd(22), ['food', 'textile', 'timber'].map((s) => `${s}:${(db.buyers[`${c[0]}|${s}`] || []).length}`).join('  '));
