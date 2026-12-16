// The team starts from the eight kits of github.com/markfulton/ai-employees (MIT), installed into employees/
// with its own installer. Each kit keeps its .installed.json receipt. Here the kits are connected to the agents.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, employees } from './config.js';

const dir = (slug) => path.join(ROOT, 'employees', slug);
const read = (slug, f) => { try { return fs.readFileSync(path.join(dir(slug), f), 'utf8'); } catch { return ''; } };

export const kits = Object.fromEntries(employees.map((e) => {
  const receipt = read(e.baseKit, '.installed.json'); const manifest = read(e.baseKit, 'employee.json');
  const k = manifest ? JSON.parse(manifest) : {};
  return [e.id, { slug: e.baseKit, name: k.name || null, version: k.version || null, installed: Boolean(receipt) }];
}));

/** The working habits of the kit, for the Claude prompt. The kit's schedules and file paths do not apply here. */
export function kitHabits(id) {
  const role = read(kits[id].slug, 'ROLE.md');
  return (role.match(/## 1\.[^\n]*\n([\s\S]*?)\n---/)?.[1] || '').trim().slice(0, 5000);
}

/** Runs the Sales kit's own copy checker on an email. Returns a list of problems, empty when the text passes. */
export function checkEmail(text) {
  const script = path.join(dir('sales-employee'), 'scripts', 'copy-check.mjs');
  if (!fs.existsSync(script)) return null;
  const r = spawnSync(process.execPath, [script, '--file', '-', '--dest', 'email', '--json'], { input: text, encoding: 'utf8', timeout: 15000 });
  if (r.status === 0) return [];
  return [(r.stdout || r.stderr || 'copy check failed').trim().slice(0, 600)];
}
