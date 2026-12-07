// Live sync (2.11): what changed in a vault since a moment, so an open iPhone and iPad can follow each other within
// seconds. The apps hear "something changed" on /api/events and then ask here for the details.
//  GET /api/sync/changes?since=<ms>[&after=<id>] → { now, changed: [...], removed: [ids], more, after? }
// A page cut short (more: true) also gives `after`, the last item's id: the next page is asked for with both, and
// carries on exactly there (by time alone, a batch of more than 2,000 items stamped in the same moment repeated forever).
// Every change to an item's favorite, caption, name, trash state, albums, people or tags stamps media.updated_at
// (database triggers, so edits from the web page count too); items deleted for good are listed in media_removed.
import { db, now } from './db.js';
import { emit } from './events.js';

const LIMIT = 2000;
/** how far back each request looks again, so a change written while the previous answer was being made isn't missed */
const OVERLAP = 2000;

export function changesHandler(req, res) {
  const v = req.vault;
  const since = Math.max(0, Number(req.query.since) || 0);
  const after = req.query.after != null && /^\d+$/.test(String(req.query.after)) ? Number(req.query.after) : null;
  const stamp = now();
  // a continuation picks up right after the last item it got (no look-back needed: the first page already had it)
  const from = after != null ? since : Math.max(0, since - OVERLAP);
  const rows = after != null
    ? db.prepare(`SELECT id, favorite, caption, filename, deleted_at, updated_at FROM media
        WHERE vault = ? AND live_hidden = 0 AND (updated_at > ? OR (updated_at = ? AND id > ?)) ORDER BY updated_at, id LIMIT ?`).all(v, since, since, after, LIMIT + 1)
    : db.prepare(`SELECT id, favorite, caption, filename, deleted_at, updated_at FROM media
        WHERE vault = ? AND live_hidden = 0 AND updated_at > ? ORDER BY updated_at, id LIMIT ?`).all(v, from, LIMIT + 1);
  const more = rows.length > LIMIT;
  if (more) rows.length = LIMIT;
  const albums = db.prepare('SELECT id, parent_id, name FROM albums WHERE vault = ?').all(v);
  const byId = new Map(albums.map((a) => [a.id, a]));
  const pathOf = (id) => {
    const parts = []; let cur = byId.get(id); let guard = 0;
    while (cur && guard++ < 32) { parts.unshift(cur.name); cur = cur.parent_id ? byId.get(cur.parent_id) : null; }
    return parts;
  };
  const albumsQ = db.prepare('SELECT album_id FROM album_media WHERE media_id = ?');
  const perfQ = db.prepare('SELECT p.name FROM performers p JOIN media_performers mp ON mp.performer_id = p.id WHERE mp.media_id = ?');
  const tagQ = db.prepare('SELECT t.name FROM tags t JOIN media_tags mt ON mt.tag_id = t.id WHERE mt.media_id = ?');
  const changed = rows.map((m) => ({
    id: m.id, favorite: m.favorite ? 1 : 0, caption: m.caption, filename: m.filename, deleted_at: m.deleted_at,
    albums: albumsQ.all(m.id).map((r) => pathOf(r.album_id)).filter((p) => p.length),
    performers: perfQ.all(m.id).map((r) => r.name),
    tags: tagQ.all(m.id).map((r) => r.name),
  }));
  const removed = more ? [] : db.prepare('SELECT media_id FROM media_removed WHERE vault = ? AND ts > ?').all(v, from).map((r) => r.media_id);
  // when the answer was cut short, the next request starts where this one stopped
  const last = rows[rows.length - 1];
  res.json({ now: more ? last.updated_at : stamp, changed, removed, more, ...(more ? { after: last.id } : {}) });
}

// requests that change the library: the open apps of that vault hear about it (debounced in emit)
const CHANGING = /^\/(sync\/(apply|remove)|media(\/|$)|trash\/|albums|performers|tags|rename\/apply|duplicates\/merge)/;
export function notifyChanges(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  // the path as seen here: routers further down change req.url while they handle the request
  const p = req.path;
  if (!CHANGING.test(p) || p.includes('/hls/')) return next();
  res.on('finish', () => {
    if (req.vault && res.statusCode < 400) emit(req.vault, 'media', { at: now() });
  });
  next();
}

/** the list of removed items doesn't need to grow for ever: a device away for longer imports again */
export function purgeRemovedLog() {
  db.prepare('DELETE FROM media_removed WHERE ts < ?').run(now() - 60 * 86400_000);
}
