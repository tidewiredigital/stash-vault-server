// In-memory activity feed (imports, conversions, server jobs) shown in the app's Activity sheet.
import { randomId } from './util.js';

const items = new Map();

export function startActivity(vault, type, title, extra = {}) {
  const a = { id: randomId(8), vault, type, title, status: 'running', progress: 0, detail: '', created: Date.now(), updated: Date.now(), ...extra };
  items.set(a.id, a);
  prune();
  return {
    a,
    update(p = {}) { Object.assign(a, p, { updated: Date.now() }); },
    done(detail = '') { Object.assign(a, { status: 'done', progress: 1, detail, updated: Date.now() }); },
    fail(err) { Object.assign(a, { status: 'failed', detail: String(err?.message || err), updated: Date.now() }); },
  };
}

function prune() {
  const list = [...items.values()].sort((x, y) => y.updated - x.updated);
  for (const it of list.slice(150)) items.delete(it.id);
  for (const it of list) if (it.status !== 'running' && Date.now() - it.updated > 6 * 3600_000) items.delete(it.id);
}

export function listActivity(vault) {
  return [...items.values()].filter((x) => x.vault === vault).sort((x, y) => y.created - x.created);
}
export function clearActivity(vault) {
  for (const [k, v] of items) if (v.vault === vault && v.status !== 'running') items.delete(k);
}
