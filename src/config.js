// Loads agency configuration (.installed.json) and environment settings.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

// Minimal .env loader (no dependency): KEY=VALUE lines.
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

export const installed = JSON.parse(fs.readFileSync(path.join(ROOT, '.installed.json'), 'utf8'));
// The agency's own timezone decides what "today" means in KPIs, deadlines and the daily plan.
process.env.TZ = process.env.AGENCY_TZ || installed.agency.timezone || 'UTC';

export const config = {
  port: Number(process.env.PORT || 3000),
  bossUser: process.env.BOSS_USER || 'boss',
  bossPassword: process.env.BOSS_PASSWORD || 'ExportPilot2026!',
  sessionSecret: process.env.SESSION_SECRET || 'change-me-in-production-' + installed.agency.name,
  dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  // Google Apps Script web-app URL that writes the Sheet ledger and sends Gmail.
  bridgeUrl: process.env.SHEETS_BRIDGE_URL || '',
  bridgeToken: process.env.BRIDGE_TOKEN || '',
  bossEmail: process.env.BOSS_EMAIL || '',
  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  model: process.env.CLAUDE_MODEL || 'claude-opus-5-5',
  effort: process.env.CLAUDE_EFFORT || 'low',
  autopilot: (process.env.AUTOPILOT || 'on') !== 'off',
  // Minimum time a task stays In Progress (ms), so the Boss can see it move on the live board.
  workMinMs: Number(process.env.WORK_MIN_MS || 6000),
  workMaxMs: Number(process.env.WORK_MAX_MS || 15000),
};

export const agency = installed.agency;
export const clients = installed.clients;
export const employees = installed.employees;
export const employeeById = Object.fromEntries(employees.map((e) => [e.id, e]));
export const specialists = employees.filter((e) => !e.isManager);

export function dayKey(d = new Date()) {
  return new Date(d).toLocaleDateString('en-CA'); // YYYY-MM-DD in agency TZ
}

export function findEmployee(text = '') {
  const t = String(text).toLowerCase();
  if (!t) return null;
  const direct = employees.find((e) => e.id === t || e.name.toLowerCase() === t);
  if (direct) return direct;
  const aliases = {
    pm: ['project manager', 'chief of staff', 'manager', 'aria'],
    researcher: ['market researcher', 'researcher', 'research', 'marco'],
    leads: ['lead hunter', 'sales', 'lead', 'buyer', 'sara'],
    outreach: ['outreach', 'partnership', 'email sequence', 'daniel'],
    content: ['content writer', 'content', 'writer', 'linkedin', 'post', 'lena'],
    compliance: ['compliance', 'hs code', 'certificate', 'customs', 'omar'],
    pricing: ['pricing', 'deal desk', 'quote', 'incoterm', 'yuki'],
    analyst: ['performance analyst', 'analyst', 'kpi', 'priya'],
  };
  for (const [id, words] of Object.entries(aliases)) {
    if (words.some((w) => t.includes(w))) return employeeById[id];
  }
  return null;
}
