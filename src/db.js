// Tiny JSON-file database + event bus. The Google Sheet ledger is the durable
// mirror (see sheets.js); on a fresh container the DB is re-hydrated from it.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { config } from './config.js';

export const bus = new EventEmitter();
bus.setMaxListeners(100);

const file = path.join(config.dataDir, 'db.json');
fs.mkdirSync(config.dataDir, { recursive: true });

const empty = () => ({ seq: { task: 0, lead: 0, post: 0, msg: 0 }, tasks: [], leads: [], posts: [], chats: [], reports: [], meta: {} });

export const db = fs.existsSync(file) ? { ...empty(), ...JSON.parse(fs.readFileSync(file, 'utf8')) } : empty();

let saveTimer = null;
export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFileSync(file + '.tmp', JSON.stringify(db, null, 1));
    fs.renameSync(file + '.tmp', file);
  }, 200);
}

export function nextId(kind, prefix) {
  db.seq[kind] = (db.seq[kind] || 0) + 1;
  return `${prefix}-${String(db.seq[kind]).padStart(4, '0')}`;
}

export function emit(type, payload) {
  bus.emit('event', { type, payload, at: new Date().toISOString() });
}

export const PRIORITIES = ['Urgent', 'High', 'Medium', 'Low'];
export const STATUSES = ['Queued', 'In Progress', 'Blocked', 'Completed'];
