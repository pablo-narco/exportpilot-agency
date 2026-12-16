// Real public data for the agents. No API keys needed.
//  - UN Comtrade (public preview API): who imports what, from where, for how much
//  - OpenStreetMap (ODbL, snapshot in src/data/buyers.json): real wholesalers / trade companies
//  - Frankfurter (central-bank reference rates): currency conversion
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

const load = (f, dflt) => { const p = path.join(ROOT, 'src', 'data', f); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : dflt; };
const AREAS = load('areas.json', {});
const BUYERS = load('buyers.json', { buyers: {}, fetched: null });
const TRADE_SNAPSHOT = load('trade.json', {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const M49 = { Germany: 276, Netherlands: 528, 'United Arab Emirates': 784, Poland: 616, Italy: 380, Japan: 392, 'United Kingdom': 826, Denmark: 208, 'Saudi Arabia': 682, France: 251, Spain: 724, Austria: 40, Belgium: 56, 'Czech Republic': 203, Sweden: 752, Switzerland: 757, Turkey: 792, Kazakhstan: 398, Uzbekistan: 860, 'United States': 842, Canada: 124, China: 156, 'South Korea': 410, India: 699, Finland: 246, Norway: 579, Latvia: 428, Lithuania: 440, Estonia: 233, Romania: 642, Singapore: 702, Malaysia: 458, Qatar: 634, Georgia: 268, Azerbaijan: 31 };

const cache = new Map();
async function comtrade(reporter, hs, year) {
  const key = `${reporter}|${hs}|${year}`;
  if (cache.has(key)) return cache.get(key);
  const url = `https://comtradeapi.un.org/public/v1/preview/C/A/HS?reporterCode=${reporter}&period=${year}&cmdCode=${hs}&flowCode=M`;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (r.ok) {
        const rows = ((await r.json()).data || []).filter((d) => d.customsCode === 'C00' && d.motCode === 0 && d.partner2Code === 0);
        const world = rows.find((d) => d.partnerCode === 0);
        const out = world ? { year, value: world.primaryValue, suppliers: rows.filter((d) => d.partnerCode !== 0).sort((a, b) => b.primaryValue - a.primaryValue).slice(0, 3).map((d) => ({ name: AREAS[d.partnerCode] || String(d.partnerCode), share: d.primaryValue / world.primaryValue })) } : null;
        cache.set(key, out);
        return out;
      }
    } catch { /* retry below */ }
    await sleep(1500 * (i + 1));
  }
  throw new Error('UN Comtrade did not answer');
}

/** Imports of one HS heading into one country: latest published year, growth against the year before, top suppliers. */
export async function importProfile(country, hs) {
  const code = M49[country];
  if (!code) return null;
  const snap = TRADE_SNAPSHOT[`${country}|${hs}`];
  try {
    const now = new Date().getFullYear();
    for (const y of [now - 1, now - 2, now - 3]) {
      const cur = await comtrade(code, hs, y);
      if (!cur) continue;
      const prev = await comtrade(code, hs, y - 1);
      return { country, hs, ...cur, growth: prev ? cur.value / prev.value - 1 : null, live: true };
    }
    return null;
  } catch (e) {
    if (snap) return { ...snap, live: false };
    throw e;
  }
}

/** 0-100 and fully explainable: market size 50 (log scale, $100k to $1bn), growth 25, open supply 25. */
export function marketScore(p) {
  const size = Math.max(0, Math.min(50, ((Math.log10(Math.max(p.value, 1)) - 5) / 4) * 50));
  const growth = p.growth === null ? 10 : Math.max(0, Math.min(25, 12.5 + p.growth * 50));
  const open = 25 * (1 - (p.suppliers[0]?.share ?? 0.5));
  return Math.round(size + growth + open);
}

export const buyersMeta = { fetched: BUYERS.fetched, source: 'OpenStreetMap contributors (ODbL)' };

/** Real companies not yet in the lead list, best documented first. */
export function findBuyers(country, segment, n, taken) {
  const list = (BUYERS.buyers[`${country}|${segment}`] || []).filter((b) => !taken.has(b.name));
  return list.map((b) => ({ ...b, score: (b.wholesale ? 40 : 20) + (b.website ? 30 : 0) + (b.phone ? 20 : 0) + (b.city ? 10 : 0) }))
    .sort((a, b) => b.score - a.score).slice(0, n);
}

const CUR = { Germany: 'EUR', Netherlands: 'EUR', Italy: 'EUR', France: 'EUR', Spain: 'EUR', Austria: 'EUR', Belgium: 'EUR', Finland: 'EUR', Latvia: 'EUR', Lithuania: 'EUR', Estonia: 'EUR', Poland: 'PLN', Japan: 'JPY', 'United Kingdom': 'GBP', Denmark: 'DKK', Sweden: 'SEK', Switzerland: 'CHF', 'Czech Republic': 'CZK', Turkey: 'TRY', China: 'CNY', India: 'INR', 'South Korea': 'KRW', Canada: 'CAD', Norway: 'NOK', Romania: 'RON', Singapore: 'SGD', Malaysia: 'MYR' };
const PEG = { 'United Arab Emirates': ['AED', 3.6725], 'Saudi Arabia': ['SAR', 3.75], Qatar: ['QAR', 3.64] }; // official USD pegs

/** USD rate for a country's currency, or null. */
export async function usdRate(country) {
  if (PEG[country]) return { cur: PEG[country][0], rate: PEG[country][1], date: 'official USD peg' };
  const cur = CUR[country];
  if (!cur) return null;
  try {
    const r = await fetch(`https://api.frankfurter.dev/v1/latest?base=USD&symbols=${cur}`, { signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    return { cur, rate: j.rates[cur], date: j.date };
  } catch { return null; }
}
export async function eurUsd() {
  try { const j = await (await fetch('https://api.frankfurter.dev/v1/latest?base=EUR&symbols=USD', { signal: AbortSignal.timeout(10000) })).json(); return j.rates.USD; } catch { return null; }
}

export const EU = ['Germany', 'Netherlands', 'Poland', 'Italy', 'Denmark', 'France', 'Spain', 'Austria', 'Belgium', 'Sweden', 'Finland', 'Latvia', 'Lithuania', 'Estonia', 'Czech Republic', 'Romania'];
export const usd = (v) => (v >= 1e9 ? `$${(v / 1e9).toFixed(2)}bn` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${Math.round(v / 1e3)}k`);
