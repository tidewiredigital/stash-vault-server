// Sync for the native iOS app (2.4.0). The phone is the master copy; the server is its backup and extra storage.
//  GET  /api/sync/export            → the whole library in one go (used to import an existing library onto the phone)
//  PUT  /api/sync/upload?name=…     → raw file body; X-Stash-Meta header (JSON) → { id, duplicate }
//  POST /api/sync/apply { items }   → make server metadata match the phone (favorite, caption, trash, albums, performers, tags)
//  POST /api/sync/remove { ids }    → items deleted for good on the phone
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db, now, getSetting, setSetting } from '../db.js';
import { ah, bad, randomId } from '../util.js';
import { DIRS } from '../config.js';
import { importMany } from '../importer.js';
import { purgeMedia, withLive } from './media.js';
import { originalPath, thumbPath, copyPath, newItemLocation, withItem } from '../storage.js';
import { emit } from '../events.js';
import { verifySecret } from '../auth.js';

export const syncRouter = express.Router();

syncRouter.get('/export', (req, res) => {
  const v = req.vault;
  const since = Number(req.query.since) || 0;   // only items added after this (ms) — the app's "what's new on the server"
  const media = db.prepare(`SELECT id, filename, ext, kind, mime, size, width, height, duration, vcodec, taken_at, added_at, favorite,
      deleted_at, caption, source, source_url, source_name, sha256, thumb_v, encrypted FROM media WHERE vault = ? AND live_hidden = 0 AND added_at > ?`).all(v, since);
  const ids = new Set(media.map((m) => m.id));
  res.json({
    now: now(),
    media,
    albums: db.prepare('SELECT id, parent_id, name, is_folder, cover_media_id, created_at, sort FROM albums WHERE vault = ?').all(v),
    album_media: db.prepare('SELECT am.album_id, am.media_id, am.added_at FROM album_media am JOIN albums a ON a.id = am.album_id WHERE a.vault = ?').all(v).filter((r) => ids.has(r.media_id)),
    performers: db.prepare('SELECT id, name, cover_media_id FROM performers WHERE vault = ?').all(v),
    media_performers: db.prepare('SELECT mp.media_id, mp.performer_id FROM media_performers mp JOIN performers p ON p.id = mp.performer_id WHERE p.vault = ?').all(v).filter((r) => ids.has(r.media_id)),
    tags: db.prepare('SELECT id, name FROM tags WHERE vault = ?').all(v),
    media_tags: db.prepare('SELECT mt.media_id, mt.tag_id FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE t.vault = ?').all(v).filter((r) => ids.has(r.media_id)),
  });
});

const readMeta = (req) => {
  try { return JSON.parse(decodeURIComponent(String(req.headers['x-stash-meta'] || '%7B%7D'))); } catch { throw bad('Bad metadata'); }
};
const saveBody = (req, file) => new Promise((resolve, reject) => {
  const out = fs.createWriteStream(file);
  req.pipe(out); out.on('finish', resolve); out.on('error', reject); req.on('error', reject);
});
const KINDS = new Set(['image', 'video', 'gif', 'live']);
const isSealed = async (file) => {
  const fh = await fs.promises.open(file, 'r');
  try { const b = Buffer.alloc(4); await fh.read(b, 0, 4, 0); return b.toString() === 'STE1' || b.toString() === 'STE2'; } finally { await fh.close(); }
};

// ---------- end-to-end encrypted backups (encrypted = 2) ----------
// The phone encrypts with its backup key before sending; the server stores the bytes as they are and can't read them.
// The backup key itself is kept here only wrapped by the user's recovery key.
syncRouter.get('/key', (req, res) => {
  const k = getSetting(`e2e.key.${req.vault}`);
  res.json(k || {});
});
syncRouter.put('/key', (req, res) => {
  const { wrapped, keyId } = req.body || {};
  if (!/^[A-Za-z0-9+/=]{40,200}$/.test(String(wrapped || '')) || !/^[a-f0-9]{16}$/.test(String(keyId || ''))) throw bad('Bad key');
  const cur = getSetting(`e2e.key.${req.vault}`);
  if (cur && cur.keyId !== keyId && db.prepare('SELECT COUNT(*) c FROM media WHERE vault = ? AND encrypted = 2').get(req.vault).c > 0) {
    if (!req.body.replace || !verifySecret(String(req.body.password || ''), getSetting('auth.passwordHash'))) throw bad('This server already has backups made with a different key');
  }
  setSetting(`e2e.key.${req.vault}`, { wrapped, keyId, at: now() });
  res.json({ ok: true });
});

async function receiveSealed(req) {
  const dir = path.join(DIRS.uploads, `app-${randomId(8)}`);
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'blob.enc');
  await saveBody(req, file);
  if (!(await isSealed(file))) { await fs.promises.rm(dir, { recursive: true, force: true }); throw bad('Not an encrypted Stash file'); }
  return { dir, file };
}

async function place(file, dst) {
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  try { await fs.promises.rename(file, dst); } catch { await fs.promises.copyFile(file, dst); await fs.promises.unlink(file).catch(() => {}); }
}

async function uploadSealed(req, res) {
  const meta = readMeta(req);
  const v = req.vault;
  const kind = KINDS.has(meta.kind) ? meta.kind : null;
  if (!kind) throw bad('Missing kind');
  const sha = /^[a-f0-9]{64}$/.test(String(meta.sha || '')) ? meta.sha : null;
  const dup = sha && db.prepare('SELECT id FROM media WHERE vault = ? AND sha256 = ? AND deleted_at IS NULL').get(v, sha);
  if (dup) { req.resume(); return res.json({ id: dup.id, duplicate: true }); }
  const { dir, file } = await receiveSealed(req);
  try {
    const uid = randomId(12).replace(/[-_]/g, 'x');
    const ext = String(meta.ext || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
    const m = { uid, ext, kind, vault: v, encrypted: 2, location: newItemLocation() };
    await place(file, originalPath(m));
    const row = {
      vault: v, uid, filename: path.basename(String(meta.filename || `item.${ext}`)).slice(0, 255), ext, kind, mime: String(meta.mime || 'application/octet-stream').slice(0, 100),
      size: Number(meta.size) || 0, width: Number(meta.width) || 0, height: Number(meta.height) || 0, duration: Number(meta.duration) || null,
      sha256: sha, added_at: now(), taken_at: Math.round(Number(meta.taken_at) || now()), encrypted: 2, playable: 1, location: m.location,
      source: meta.source === 'browser' ? 'browser' : 'app', source_url: meta.source_url || null, source_name: meta.source_name || null, meta: '{}',
    };
    const cols = Object.keys(row);
    const id = Number(db.prepare(`INSERT INTO media (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c])).lastInsertRowid);
    emit(v, 'media');
    res.json({ id, duplicate: false });
  } finally {
    fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** the phone's encrypted thumbnail for an end-to-end item */
syncRouter.put('/thumb/:id', ah(async (req, res) => {
  const m = db.prepare('SELECT * FROM media WHERE id = ? AND vault = ?').get(Number(req.params.id), req.vault);
  if (!m || m.encrypted !== 2) throw bad('Not an end-to-end item');
  const { dir, file } = await receiveSealed(req);
  try {
    await place(file, thumbPath(m));
    db.prepare('UPDATE media SET thumb_v = COALESCE(thumb_v, 1) + 1 WHERE id = ?').run(m.id);
    emit(req.vault, 'media');
    res.json({ ok: true });
  } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}));

/** replace an existing (readable) backup with the phone's end-to-end encrypted copy, keeping its id, albums and tags */
syncRouter.put('/reseal/:id', ah(async (req, res) => {
  const m = db.prepare('SELECT * FROM media WHERE id = ? AND vault = ?').get(Number(req.params.id), req.vault);
  if (!m) throw bad('Not found');
  const meta = readMeta(req);
  const { dir, file } = await receiveSealed(req);
  try {
    // inside the item's lock, re-read: a move or encryption job that ran meanwhile changed where its files are
    const found = await withItem(m.id, async () => {
      const cur = db.prepare('SELECT * FROM media WHERE id = ?').get(m.id);
      if (!cur) return false;
      const n = { ...cur, encrypted: 2 };
      // an item that's already end-to-end keeps its sealed thumbnail (the same path) until the phone sends the new one
      const old = [originalPath(cur), cur.encrypted === 2 ? null : thumbPath(cur), copyPath(cur, 'mp4'), copyPath(cur, 'jpg')];
      await place(file, originalPath(n));
      for (const f of old) if (f && f !== originalPath(n)) await fs.promises.unlink(f).catch(() => {});
      const sha = /^[a-f0-9]{64}$/.test(String(meta.sha || '')) ? meta.sha : null;
      db.prepare('UPDATE media SET encrypted = 2, has_copy = 0, display_ext = NULL, playable = 1, phash = NULL, meta = ?, sha256 = COALESCE(?, sha256), thumb_v = COALESCE(thumb_v, 1) + 1 WHERE id = ?')
        .run('{}', sha, cur.id);
      return true;
    });
    if (!found) throw bad('Not found');
    emit(req.vault, 'media');
    res.json({ ok: true });
  } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}));

syncRouter.put('/upload', ah(async (req, res) => {
  if (req.headers['x-stash-e2e'] === '1') return uploadSealed(req, res);
  const meta = readMeta(req);
  const name = path.basename(String(req.query.name || meta.filename || 'upload.bin'));
  const dir = path.join(DIRS.uploads, `app-${randomId(8)}`);
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(file);
      req.pipe(out); out.on('finish', resolve); out.on('error', reject); req.on('error', reject);
    });
    const r = await importMany([{ path: file, name, mode: 'move', mtime: meta.taken_at || null }], {
      vault: req.vault, dest: {}, mode: 'move', source: meta.source === 'browser' ? 'browser' : 'app', sourceUrl: meta.source_url || '', sourceName: meta.source_name || '',
    });
    const id = r.mediaIds[0];
    if (!id) throw bad(r.errors[0] || 'Import failed');
    if (meta.taken_at) db.prepare('UPDATE media SET taken_at = ? WHERE id = ?').run(Number(meta.taken_at), id);
    res.json({ id, duplicate: r.duplicates > 0 });
  } finally {
    fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}));

/** find or create an album by its folder path, e.g. ["Trips", "Rome"] */
function albumByPath(vault, parts) {
  let parent = null;
  parts.forEach((name, i) => {
    const folder = i < parts.length - 1 ? 1 : 0;
    const ex = db.prepare('SELECT id FROM albums WHERE vault = ? AND name = ? AND is_folder = ? AND IFNULL(parent_id, 0) = ?').get(vault, name, folder, parent || 0);
    parent = ex ? ex.id : Number(db.prepare('INSERT INTO albums (vault, parent_id, name, is_folder, created_at) VALUES (?,?,?,?,?)').run(vault, parent, name, folder, now()).lastInsertRowid);
  });
  return parent;
}

syncRouter.post('/apply', (req, res) => {
  const v = req.vault;
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 5000) : [];
  let n = 0;
  db.transaction(() => {
    for (const it of items) {
      const m = db.prepare('SELECT id FROM media WHERE id = ? AND vault = ?').get(Number(it.id), v);
      if (!m) continue;
      db.prepare('UPDATE media SET favorite = ?, caption = ?, filename = COALESCE(?, filename), deleted_at = ? WHERE id = ?')
        .run(it.favorite ? 1 : 0, it.caption ?? null, it.filename || null, it.deleted_at ? Number(it.deleted_at) : null, m.id);
      if (Array.isArray(it.albums)) {
        db.prepare('DELETE FROM album_media WHERE media_id = ? AND album_id IN (SELECT id FROM albums WHERE vault = ?)').run(m.id, v);
        for (const p of it.albums) {
          const parts = (Array.isArray(p) ? p : String(p).split(' / ')).map((x) => String(x).trim()).filter(Boolean);
          if (parts.length) db.prepare('INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?,?,?)').run(albumByPath(v, parts), m.id, now());
        }
      }
      if (Array.isArray(it.performers)) {
        db.prepare('DELETE FROM media_performers WHERE media_id = ?').run(m.id);
        for (const name of it.performers.map((x) => String(x).trim()).filter(Boolean)) {
          const ex = db.prepare('SELECT id FROM performers WHERE vault = ? AND name = ? COLLATE NOCASE').get(v, name);
          const pid = ex ? ex.id : Number(db.prepare('INSERT INTO performers (vault, name, created_at) VALUES (?,?,?)').run(v, name, now()).lastInsertRowid);
          db.prepare('INSERT OR IGNORE INTO media_performers (media_id, performer_id) VALUES (?,?)').run(m.id, pid);
        }
      }
      if (Array.isArray(it.tags)) {
        db.prepare('DELETE FROM media_tags WHERE media_id = ?').run(m.id);
        for (const name of it.tags.map((x) => String(x).trim()).filter(Boolean)) {
          db.prepare('INSERT OR IGNORE INTO tags (vault, name) VALUES (?,?)').run(v, name);
          const t = db.prepare('SELECT id FROM tags WHERE vault = ? AND name = ?').get(v, name);
          db.prepare('INSERT OR IGNORE INTO media_tags (media_id, tag_id) VALUES (?,?)').run(m.id, t.id);
        }
      }
      n++;
    }
  })();
  res.json({ ok: true, applied: n });
});

syncRouter.post('/remove', ah(async (req, res) => {
  const ids = (req.body?.ids || []).map(Number).filter(Boolean);
  const own = ids.length ? db.prepare(`SELECT id FROM media WHERE vault = ? AND id IN (${ids.map(() => '?').join(',')})`).all(req.vault, ...ids).map((r) => r.id) : [];
  await purgeMedia(withLive(own)); // a live photo's hidden video goes with it
  res.json({ ok: true, removed: own.length });
}));
