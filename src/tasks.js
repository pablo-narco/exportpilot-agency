import { db, save, emit, nextId, PRIORITIES, STATUSES } from './db.js';
import { employeeById } from './config.js';
import { sheets } from './sheets.js';

export function createTask({ title, description = '', agentId, priority = 'Medium', deadline = null, assignedBy = 'Boss', parentId = null }) {
  if (!employeeById[agentId]) throw new Error(`Unknown employee "${agentId}"`);
  if (!title || !String(title).trim()) throw new Error('Task title is required');
  if (!PRIORITIES.includes(priority)) priority = 'Medium';
  const now = new Date().toISOString();
  const task = {
    id: nextId('task', 'T'), createdAt: now, assignedBy, agentId,
    title: String(title).trim().slice(0, 200), description: String(description).trim().slice(0, 4000),
    priority, deadline: deadline || null, status: 'Queued',
    startedAt: null, completedAt: null, blockedReason: null, parentId, output: '', events: [{ at: now, status: 'Queued', note: `Assigned by ${assignedBy}` }],
  };
  db.tasks.push(task);
  save();
  sheets.upsertTask(task);
  emit('task', task);
  return task;
}

export function setStatus(task, status, extra = {}) {
  if (!STATUSES.includes(status)) throw new Error('Bad status');
  const now = new Date().toISOString();
  task.status = status;
  if (status === 'In Progress') { task.startedAt = task.startedAt || now; task.blockedReason = null; }
  if (status === 'Completed') task.completedAt = now;
  if (status === 'Queued') { task.blockedReason = null; task.completedAt = null; }
  Object.assign(task, extra);
  task.events = task.events || [];
  task.events.push({ at: now, status, note: extra.blockedReason || extra.note || '' });
  delete task.note;
  save();
  sheets.upsertTask(task);
  emit('task', task);
  return task;
}

export function getTask(id) {
  return db.tasks.find((t) => t.id === id);
}

export function filterTasks({ agentId, status, priority, date, q } = {}) {
  return db.tasks.filter((t) =>
    (!agentId || t.agentId === agentId) &&
    (!status || t.status === status) &&
    (!priority || t.priority === priority) &&
    (!date || new Date(t.createdAt).toLocaleDateString('en-CA') === date) &&
    (!q || (t.title + ' ' + t.description).toLowerCase().includes(String(q).toLowerCase())),
  ).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
