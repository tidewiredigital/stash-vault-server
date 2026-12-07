import express from 'express';
import { db, now } from '../db.js';
import { bad, notFound } from '../util.js';

/** a cover must be one of this vault's own items */
const ownMedia = (req, id) => (id && db.prepare('SELECT id FROM media WHERE id = ? AND vault = ?').get(Number(id), req.vault)?.id) || null;

export const collectionsRouter = express.Router();

const thumbRef = (id) => (id ? db.prepare('SELECT id, thumb_v v FROM media WHERE id = ? AND deleted_at IS NULL').get(id) || null : null);

function albumCover(a) {
  if (a.cover_media_id) { const c = thumbRef(a.cover_media_id); if (c) return c; }
  return db.prepare(`SELECT m.id, m.thumb_v v FROM media m JOIN album_media am ON am.media_id = m.id
    WHERE am.album_id = ? AND m.deleted_at IS NULL ORDER BY am.added_at DESC LIMIT 1`).get(a.id) || null;
}

function albumOut(a) {
  if (a.is_folder) {
    const kids = db.prepare('SELECT * FROM albums WHERE parent_id = ? ORDER BY sort, name COLLATE NOCASE').all(a.id);
    return { id: a.id, name: a.name, folder: true, parent: a.parent_id, pinned: a.pinned, children: kids.length, covers: kids.slice(0, 4).map((k) => (k.is_folder ? null : albumCover(k))).filter(Boolean) };
  }
  const count = db.prepare('SELECT COUNT(*) c FROM album_media am JOIN media m ON m.id = am.media_id WHERE am.album_id = ? AND m.deleted_at IS NULL').get(a.id).c;
  return { id: a.id, name: a.name, folder: false, parent: a.parent_id, pinned: a.pinned, count, cover: albumCover(a) };
}

function getAlbum(req, id) {
  const a = db.prepare('SELECT * FROM albums WHERE id = ? AND vault = ?').get(Number(id), req.vault);
  if (!a) throw notFound('Album not found');
  return a;
}

// ---------- albums & folders ----------
collectionsRouter.get('/albums', (req, res) => {
  const p = req.query.parent;
  let rows;
  if (p === 'all') rows = db.prepare('SELECT * FROM albums WHERE vault = ? ORDER BY name COLLATE NOCASE').all(req.vault);
  else if (p && p !== 'root') rows = db.prepare('SELECT * FROM albums WHERE vault = ? AND parent_id = ? ORDER BY sort, name COLLATE NOCASE').all(req.vault, Number(p));
  else rows = db.prepare('SELECT * FROM albums WHERE vault = ? AND parent_id IS NULL ORDER BY sort, name COLLATE NOCASE').all(req.vault);
  const out = rows.map(albumOut);
  if (p === 'all') {
    // include breadcrumb path for pickers
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const o of out) {
      const parts = []; let cur = byId.get(o.parent);
      while (cur) { parts.unshift(cur.name); cur = byId.get(cur.parent_id); }
      o.path = parts.join(' / ');
    }
  }
  res.json(out);
});

collectionsRouter.get('/albums/:id', (req, res) => {
  const a = getAlbum(req, req.params.id);
  const crumbs = []; let cur = a.parent_id;
  while (cur) { const p = db.prepare('SELECT id, name, parent_id FROM albums WHERE id = ?').get(cur); if (!p) break; crumbs.unshift({ id: p.id, name: p.name }); cur = p.parent_id; }
  res.json({ ...albumOut(a), crumbs });
});

collectionsRouter.post('/albums', (req, res) => {
  const { name, parentId, folder } = req.body || {};
  if (!name || !String(name).trim()) throw bad('Name required');
  if (parentId) { const p = getAlbum(req, parentId); if (!p.is_folder) throw bad('Parent must be a folder'); }
  const id = db.prepare('INSERT INTO albums (vault, parent_id, name, is_folder, created_at) VALUES (?,?,?,?,?)')
    .run(req.vault, parentId || null, String(name).trim().slice(0, 120), folder ? 1 : 0, now()).lastInsertRowid;
  res.json(albumOut(db.prepare('SELECT * FROM albums WHERE id = ?').get(id)));
});

collectionsRouter.patch('/albums/:id', (req, res) => {
  const a = getAlbum(req, req.params.id);
  const b = req.body || {};
  if (b.name !== undefined) db.prepare('UPDATE albums SET name = ? WHERE id = ?').run(String(b.name).trim().slice(0, 120) || a.name, a.id);
  if (b.coverMediaId !== undefined) db.prepare('UPDATE albums SET cover_media_id = ? WHERE id = ?').run(ownMedia(req, b.coverMediaId), a.id);
  if (b.pinned !== undefined) db.prepare('UPDATE albums SET pinned = ? WHERE id = ?').run(b.pinned ? 1 : 0, a.id);
  if (b.parentId !== undefined) {
    const target = b.parentId ? getAlbum(req, b.parentId) : null;
    if (target && !target.is_folder) throw bad('Can only move into a folder');
    // prevent cycles
    let cur = target; while (cur) { if (cur.id === a.id) throw bad('Cannot move a folder into itself'); cur = cur.parent_id ? db.prepare('SELECT * FROM albums WHERE id = ?').get(cur.parent_id) : null; }
    db.prepare('UPDATE albums SET parent_id = ? WHERE id = ?').run(target ? target.id : null, a.id);
  }
  res.json({ ok: true });
});

collectionsRouter.delete('/albums/:id', (req, res) => {
  const a = getAlbum(req, req.params.id);
  // children move up to the parent; media stays in the library
  db.prepare('UPDATE albums SET parent_id = ? WHERE parent_id = ?').run(a.parent_id, a.id);
  db.prepare('DELETE FROM albums WHERE id = ?').run(a.id);
  res.json({ ok: true });
});

collectionsRouter.post('/albums/:id/media', (req, res) => {
  const a = getAlbum(req, req.params.id);
  if (a.is_folder) throw bad('Cannot add media to a folder');
  const t = now();
  const st = db.prepare('INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) SELECT ?, id, ? FROM media WHERE id = ? AND vault = ?');
  db.transaction(() => (req.body.ids || []).forEach((id) => st.run(a.id, t, Number(id), req.vault)))();
  res.json({ ok: true });
});
collectionsRouter.post('/albums/:id/remove', (req, res) => {
  const a = getAlbum(req, req.params.id);
  const st = db.prepare('DELETE FROM album_media WHERE album_id = ? AND media_id = ?');
  db.transaction(() => (req.body.ids || []).forEach((id) => st.run(a.id, Number(id))))();
  res.json({ ok: true });
});

// ---------- performers ----------
function performerOut(p) {
  const count = db.prepare('SELECT COUNT(*) c FROM media_performers mp JOIN media m ON m.id = mp.media_id WHERE mp.performer_id = ? AND m.deleted_at IS NULL').get(p.id).c;
  let cover = p.cover_media_id ? thumbRef(p.cover_media_id) : null;
  if (!cover) cover = db.prepare(`SELECT m.id, m.thumb_v v FROM media m JOIN media_performers mp ON mp.media_id = m.id WHERE mp.performer_id = ? AND m.deleted_at IS NULL
    ORDER BY (m.kind IN ('image','live')) DESC, m.added_at DESC LIMIT 1`).get(p.id) || null;
  return { id: p.id, name: p.name, count, cover, pinned: p.pinned };
}
const getPerformer = (req, id) => {
  const p = db.prepare('SELECT * FROM performers WHERE id = ? AND vault = ?').get(Number(id), req.vault);
  if (!p) throw notFound('Person not found');
  return p;
};

collectionsRouter.get('/performers', (req, res) => {
  const rows = db.prepare('SELECT * FROM performers WHERE vault = ? ORDER BY name COLLATE NOCASE').all(req.vault).map(performerOut);
  if (req.query.sort === 'count') rows.sort((a, b) => b.count - a.count);
  res.json(rows);
});
collectionsRouter.get('/performers/:id', (req, res) => res.json(performerOut(getPerformer(req, req.params.id))));
collectionsRouter.post('/performers', (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 120);
  if (!name) throw bad('Name required');
  const ex = db.prepare('SELECT * FROM performers WHERE vault = ? AND name = ? COLLATE NOCASE').get(req.vault, name);
  if (ex) return res.json(performerOut(ex));
  const id = db.prepare('INSERT INTO performers (vault, name, created_at) VALUES (?,?,?)').run(req.vault, name, now()).lastInsertRowid;
  res.json(performerOut(db.prepare('SELECT * FROM performers WHERE id = ?').get(id)));
});
collectionsRouter.patch('/performers/:id', (req, res) => {
  const p = getPerformer(req, req.params.id);
  const b = req.body || {};
  if (b.name !== undefined) {
    const name = String(b.name).trim().slice(0, 120);
    const clash = db.prepare('SELECT id FROM performers WHERE vault = ? AND name = ? COLLATE NOCASE AND id != ?').get(req.vault, name, p.id);
    if (clash) throw bad('Someone with that name already exists. Use Merge instead.');
    if (name) db.prepare('UPDATE performers SET name = ? WHERE id = ?').run(name, p.id);
  }
  if (b.coverMediaId !== undefined) db.prepare('UPDATE performers SET cover_media_id = ? WHERE id = ?').run(ownMedia(req, b.coverMediaId), p.id);
  if (b.pinned !== undefined) db.prepare('UPDATE performers SET pinned = ? WHERE id = ?').run(b.pinned ? 1 : 0, p.id);
  res.json({ ok: true });
});
collectionsRouter.post('/performers/:id/merge', (req, res) => {
  const p = getPerformer(req, req.params.id); const into = getPerformer(req, req.body.intoId);
  db.transaction(() => {
    db.prepare('INSERT OR IGNORE INTO media_performers (media_id, performer_id) SELECT media_id, ? FROM media_performers WHERE performer_id = ?').run(into.id, p.id);
    db.prepare('DELETE FROM performers WHERE id = ?').run(p.id);
  })();
  res.json({ ok: true });
});
collectionsRouter.delete('/performers/:id', (req, res) => {
  const p = getPerformer(req, req.params.id);
  db.prepare('DELETE FROM performers WHERE id = ?').run(p.id);
  res.json({ ok: true });
});

// ---------- tags ----------
collectionsRouter.get('/tags', (req, res) => {
  res.json(db.prepare(`SELECT t.id, t.name, COUNT(m.id) count,
      (SELECT m2.id FROM media m2 JOIN media_tags mt2 ON mt2.media_id = m2.id WHERE mt2.tag_id = t.id AND m2.deleted_at IS NULL ORDER BY m2.added_at DESC LIMIT 1) cover
    FROM tags t LEFT JOIN media_tags mt ON mt.tag_id = t.id LEFT JOIN media m ON m.id = mt.media_id AND m.deleted_at IS NULL
    WHERE t.vault = ? GROUP BY t.id ORDER BY t.name COLLATE NOCASE`).all(req.vault).map((t) => ({ ...t, cover: t.cover ? thumbRef(t.cover) : null })));
});
collectionsRouter.patch('/tags/:id', (req, res) => {
  const t = db.prepare('SELECT * FROM tags WHERE id = ? AND vault = ?').get(Number(req.params.id), req.vault);
  if (!t) throw notFound();
  const name = String(req.body?.name || '').trim();
  if (!name) throw bad('Name required');
  const clash = db.prepare('SELECT id FROM tags WHERE vault = ? AND name = ? AND id != ?').get(req.vault, name, t.id);
  db.transaction(() => {
    if (clash) { // merge
      db.prepare('INSERT OR IGNORE INTO media_tags (media_id, tag_id) SELECT media_id, ? FROM media_tags WHERE tag_id = ?').run(clash.id, t.id);
      db.prepare('DELETE FROM tags WHERE id = ?').run(t.id);
    } else db.prepare('UPDATE tags SET name = ? WHERE id = ?').run(name, t.id);
  })();
  res.json({ ok: true, merged: !!clash });
});
collectionsRouter.delete('/tags/:id', (req, res) => {
  db.prepare('DELETE FROM tags WHERE id = ? AND vault = ?').run(Number(req.params.id), req.vault);
  res.json({ ok: true });
});

// ---------- overview counts for Collections ----------
collectionsRouter.get('/collections/summary', (req, res) => {
  const v = req.vault;
  const c = (sql, ...p) => db.prepare(sql).get(v, ...p).c;
  const latest = (sql, ...p) => db.prepare(sql).get(v, ...p) || null;
  const base = 'FROM media WHERE vault = ? AND deleted_at IS NULL AND live_hidden = 0';
  res.json({
    favorites: { count: c(`SELECT COUNT(*) c ${base} AND favorite = 1`), cover: latest(`SELECT id, thumb_v v ${base} AND favorite = 1 ORDER BY added_at DESC LIMIT 1`) },
    recent: { count: c(`SELECT COUNT(*) c ${base} AND added_at > ?`, now() - 30 * 86400_000), cover: latest(`SELECT id, thumb_v v ${base} ORDER BY added_at DESC LIMIT 1`) },
    videos: { count: c(`SELECT COUNT(*) c ${base} AND kind = 'video'`), cover: latest(`SELECT id, thumb_v v ${base} AND kind = 'video' ORDER BY added_at DESC LIMIT 1`) },
    photos: { count: c(`SELECT COUNT(*) c ${base} AND kind IN ('image','live')`), cover: latest(`SELECT id, thumb_v v ${base} AND kind IN ('image','live') ORDER BY added_at DESC LIMIT 1`) },
    gifs: { count: c(`SELECT COUNT(*) c ${base} AND kind = 'gif'`) },
    live: { count: c(`SELECT COUNT(*) c ${base} AND kind = 'live'`) },
    browser: { count: c(`SELECT COUNT(*) c ${base} AND source = 'browser'`) },
    tracker: { count: c(`SELECT COUNT(*) c ${base} AND source = 'tracker'`) },
    untagged: { count: c(`SELECT COUNT(*) c ${base} AND NOT EXISTS (SELECT 1 FROM media_performers x WHERE x.media_id = media.id) AND NOT EXISTS (SELECT 1 FROM media_tags y WHERE y.media_id = media.id)`) },
    trash: { count: db.prepare('SELECT COUNT(*) c FROM media WHERE vault = ? AND deleted_at IS NOT NULL').get(v).c },
    all: { count: c(`SELECT COUNT(*) c ${base}`) },
  });
});

// ---------- search ----------
collectionsRouter.get('/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ performers: [], tags: [], albums: [], media: [] });
  const like = `%${q}%`; const v = req.vault;
  const performers = db.prepare('SELECT * FROM performers WHERE vault = ? AND name LIKE ? ORDER BY name LIMIT 20').all(v, like).map(performerOut);
  const tags = db.prepare('SELECT id, name FROM tags WHERE vault = ? AND name LIKE ? ORDER BY name LIMIT 20').all(v, like);
  const albums = db.prepare('SELECT * FROM albums WHERE vault = ? AND name LIKE ? ORDER BY name LIMIT 20').all(v, like).map(albumOut);
  const media = db.prepare(`SELECT DISTINCT m.id, m.kind k, m.width w, m.height h, m.duration d, m.favorite f, m.thumb_v v, m.taken_at t, m.added_at a, CASE WHEN m.encrypted = 2 THEN 1 END e FROM media m
    LEFT JOIN media_tags mt ON mt.media_id = m.id LEFT JOIN tags t ON t.id = mt.tag_id
    LEFT JOIN media_performers mp ON mp.media_id = m.id LEFT JOIN performers p ON p.id = mp.performer_id
    WHERE m.vault = ? AND m.deleted_at IS NULL AND m.live_hidden = 0 AND (m.filename LIKE ? OR m.caption LIKE ? OR t.name LIKE ? OR p.name LIKE ? OR m.source_name LIKE ?)
    ORDER BY m.added_at DESC LIMIT 500`).all(v, like, like, like, like, like).map((x) => ({ ...x, d: x.d ? Math.round(x.d) : 0 }));
  res.json({ performers, tags, albums, media });
});
