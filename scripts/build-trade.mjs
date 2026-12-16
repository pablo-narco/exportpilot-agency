// Saves a copy of the UN Comtrade figures for our clients' target markets, used only if the live service does not answer.
import fs from 'node:fs';
const { importProfile } = await import('../src/sources.js'); const { clients } = await import('../src/config.js');
const out = {};
for (const c of clients) for (const t of c.targets) { try { const p = await importProfile(t, c.hs); if (p) out[`${t}|${c.hs}`] = p; console.log(t, c.hs, p && [p.year, Math.round(p.value), p.growth?.toFixed(3), p.suppliers.map((s) => s.name).join('/')]); } catch (e) { console.log(t, c.hs, e.message); } }
fs.writeFileSync('src/data/trade.json', JSON.stringify(out, null, 1));
