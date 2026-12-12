// Sync for the native iOS app (2.4.0). The phone is the master copy; the server is its backup and extra storage.
//  GET  /api/sync/export            → the whole library in one go (used to import an existing library onto the phone)
//  PUT  /api/sync/upload?name=…     → raw file body; X-Stash-Meta header (JSON) → { id, duplicate }
//  POST /api/sync/apply { items }   → make server metadata match the phone (favorite, caption, trash, albums, performers, tags)
//  POST /api/sync/remove { ids }    → items deleted for good on the phone
//  /api/sync/notes…                 → Secure Notes, end-to-end encrypted (2.17.0): see below
//  /api/sync/passwords…             → saved browser passwords, end-to-end encrypted (2.18.0): see below
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db, now, getSetting, setSetting } from '../db.js';
import { ah, bad, randomId, safeName } from '../util.js';
import { DIRS, MEDIA_DIR } from '../config.js';
import { importMany } from '../importer.js';
import { purgeMedia, withLive } from './media.js';
import { originalPath, thumbPath, copyPath, newItemLocation, withItem } from '../storage.js';
import { emit } from '../events.js';
import { checkPassword } from '../auth.js';
import { saneDuration } from '../mediatools.js';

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
// a file from the app: up to 100 GB, and never into the last 2 GB of free space (a never-ending upload used to fill the disk)
const MAX_UPLOAD = 100 * 1024 ** 3;
const KEEP_FREE = 2 * 1024 ** 3;
const saveBody = async (req, file, max = MAX_UPLOAD) => {
  let room = Math.min(max, MAX_UPLOAD);
  try { const st = await fs.promises.statfs(path.dirname(file)); room = Math.min(room, st.bavail * st.bsize - KEEP_FREE); } catch { /* unknown */ }
  const declared = Number(req.headers['content-length']);
  const tooBig = () => bad(room < max ? 'Your server doesn\'t have enough free space for this file' : 'Too big');
  if (room <= 0 || declared > room) { req.resume(); throw tooBig(); }
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    let n = 0;
    req.on('data', (d) => {
      n += d.length;
      // stopped as soon as it's over the limit, not after the whole body is on disk
      if (n > room) { req.unpipe(out); out.destroy(); req.destroy(); reject(tooBig()); }
    });
    // a client that disconnects halfway: the upload ends here (it used to wait forever, holding anything it held)
    req.on('aborted', () => { out.destroy(); reject(bad('The upload was interrupted')); });
    req.on('close', () => { if (!req.complete) { out.destroy(); reject(bad('The upload was interrupted')); } });
    req.pipe(out); out.on('finish', resolve); out.on('error', reject); req.on('error', reject);
  });
};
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
syncRouter.put('/key', ah(async (req, res) => {
  const { wrapped, keyId } = req.body || {};
  if (!/^[A-Za-z0-9+/=]{40,200}$/.test(String(wrapped || '')) || !/^[a-f0-9]{16}$/.test(String(keyId || ''))) throw bad('Bad key');
  const cur = getSetting(`e2e.key.${req.vault}`);
  // replacing the key makes everything sealed with the old one unreadable (and the notes and passwords are deleted
  // below): only with the server password, whenever there's anything to lose
  const sealedMedia = cur && db.prepare('SELECT COUNT(*) c FROM media WHERE vault = ? AND encrypted = 2').get(req.vault).c > 0;
  const sealedOther = cur && (fs.existsSync(passwordsFile(req.vault)) || fs.existsSync(path.join(notesDir(req.vault), 'index.enc')));
  if (cur && cur.keyId !== keyId && (sealedMedia || sealedOther)) {
    if (!req.body.replace || !(await checkPassword(req, String(req.body.password || '')))) throw bad('This server already has backups made with a different key');
  }
  // notes and passwords sealed with the old key could never be opened again
  if (cur && cur.keyId !== keyId) {
    await fs.promises.rm(notesDir(req.vault), { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(passwordsFile(req.vault), { force: true }).catch(() => {});
    setSetting(`e2e.passwordsAt.${req.vault}`, null);
  }
  setSetting(`e2e.key.${req.vault}`, { wrapped, keyId, at: now() });
  res.json({ ok: true });
}));

async function receiveSealed(req, max = MAX_UPLOAD) {
  const dir = path.join(DIRS.uploads, `app-${randomId(8)}`);
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'blob.enc');
  // an upload that fails halfway (too big, interrupted) leaves nothing behind
  try { await saveBody(req, file, max); } catch (e) { await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); throw e; }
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
      size: Number(meta.size) || 0, width: Number(meta.width) || 0, height: Number(meta.height) || 0, duration: saneDuration(meta.duration) || null,
      sha256: sha, added_at: now(), taken_at: Math.round(Number(meta.taken_at) || now()), encrypted: 2, playable: 1, location: m.location,
      source: meta.source === 'browser' ? 'browser' : 'app',
      source_url: meta.source_url ? String(meta.source_url).slice(0, 4096) : null, source_name: meta.source_name ? String(meta.source_name).slice(0, 255) : null, meta: '{}',
    };
    const cols = Object.keys(row);
    let id;
    try {
      id = Number(db.prepare(`INSERT INTO media (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c])).lastInsertRowid);
    } catch (e) {
      // the file is already in place: without its row nothing would ever remove it
      await fs.promises.unlink(originalPath(m)).catch(() => {});
      throw e;
    }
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
  const name = safeName(path.basename(String(req.query.name || meta.filename || 'upload.bin')), 200);
  const dir = path.join(DIRS.uploads, `app-${randomId(8)}`);
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  try {
    await saveBody(req, file);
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
        .run(it.favorite ? 1 : 0, it.caption == null ? null : String(it.caption).slice(0, 5000), it.filename ? safeName(it.filename, 200) : null,
          it.deleted_at ? Number(it.deleted_at) : null, m.id);
      if (Array.isArray(it.albums)) {
        db.prepare('DELETE FROM album_media WHERE media_id = ? AND album_id IN (SELECT id FROM albums WHERE vault = ?)').run(m.id, v);
        for (const p of it.albums) {
          const parts = (Array.isArray(p) ? p : String(p).split(' / ')).map((x) => String(x).trim().slice(0, 200)).filter(Boolean).slice(0, 10);
          if (parts.length) db.prepare('INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?,?,?)').run(albumByPath(v, parts), m.id, now());
        }
      }
      if (Array.isArray(it.performers)) {
        db.prepare('DELETE FROM media_performers WHERE media_id = ?').run(m.id);
        for (const name of it.performers.slice(0, 200).map((x) => String(x).trim().slice(0, 200)).filter(Boolean)) {
          const ex = db.prepare('SELECT id FROM performers WHERE vault = ? AND name = ? COLLATE NOCASE').get(v, name);
          const pid = ex ? ex.id : Number(db.prepare('INSERT INTO performers (vault, name, created_at) VALUES (?,?,?)').run(v, name, now()).lastInsertRowid);
          db.prepare('INSERT OR IGNORE INTO media_performers (media_id, performer_id) VALUES (?,?)').run(m.id, pid);
        }
      }
      if (Array.isArray(it.tags)) {
        db.prepare('DELETE FROM media_tags WHERE media_id = ?').run(m.id);
        for (const name of it.tags.slice(0, 200).map((x) => String(x).trim().slice(0, 200)).filter(Boolean)) {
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

// ---------- Secure Notes (2.17.0) ----------
// The phone keeps its notes in one encrypted index (text, folders, which notes were deleted) plus one encrypted file
// per picture, video, scan or drawing. All of it is sealed with the backup key on the phone: the server only stores
// the bytes and can't read any of it. Only accepted once this vault has an end-to-end backup key.
//  GET    /api/sync/notes              → { index: { size, at } | null, files: [names] }
//  GET    /api/sync/notes/index        → the sealed index
//  PUT    /api/sync/notes/index        → replace the sealed index
//  GET    /api/sync/notes/files/:name  → one sealed attachment
//  PUT    /api/sync/notes/files/:name  → store one sealed attachment
//  POST   /api/sync/notes/prune { keep } → remove the attachments no note uses any more
const NOTE_FILE = /^[a-z0-9]{8,64}(-t)?\.enc$/;
function notesDir(vault) {
  if (!/^[a-z0-9_-]{1,40}$/i.test(String(vault))) throw bad('Bad vault');
  return path.join(MEDIA_DIR, 'notes', vault);
}
const noteFile = (req) => {
  const name = String(req.params.name || '');
  if (!NOTE_FILE.test(name)) throw bad('Bad file name');
  return path.join(notesDir(req.vault), 'files', name);
};
const needKey = (req) => { if (!getSetting(`e2e.key.${req.vault}`)) throw bad('This server has no end-to-end backup key yet'); };
// a sealed body to a temporary file, then moved into place in one step (a half-sent upload never replaces a good copy)
async function storeSealed(req, dest, max) {
  const declared = Number(req.headers['content-length']);
  if (declared > max) { req.resume(); throw bad('Too big'); }
  const { dir, file } = await receiveSealed(req, max);
  try {
    if ((await fs.promises.stat(file)).size > max) throw bad('Too big');
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await place(file, dest);
  } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

syncRouter.get('/notes', ah(async (req, res) => {
  const dir = notesDir(req.vault);
  let index = null;
  try { const st = await fs.promises.stat(path.join(dir, 'index.enc')); index = { size: st.size, at: st.mtimeMs }; } catch { /* none yet */ }
  let files = [];
  try { files = (await fs.promises.readdir(path.join(dir, 'files'))).filter((n) => NOTE_FILE.test(n)); } catch { /* none yet */ }
  res.json({ index, files });
}));
syncRouter.get('/notes/index', ah(async (req, res) => {
  const f = path.join(notesDir(req.vault), 'index.enc');
  if (!fs.existsSync(f)) return res.status(404).json({ error: 'No notes backed up yet' });
  res.set('Cache-Control', 'no-store');
  res.sendFile(f);
}));
syncRouter.put('/notes/index', ah(async (req, res) => {
  needKey(req);
  await storeSealed(req, path.join(notesDir(req.vault), 'index.enc'), 256 * 1024 ** 2);
  res.json({ ok: true });
}));
syncRouter.get('/notes/files/:name', ah(async (req, res) => {
  const f = noteFile(req);
  if (!fs.existsSync(f)) return res.status(404).json({ error: 'Not found' });
  res.set('Cache-Control', 'no-store');
  res.sendFile(f);
}));
syncRouter.put('/notes/files/:name', ah(async (req, res) => {
  needKey(req);
  await storeSealed(req, noteFile(req), MAX_UPLOAD);
  res.json({ ok: true });
}));
syncRouter.post('/notes/prune', ah(async (req, res) => {
  const keep = req.body?.keep;
  if (!Array.isArray(keep)) throw bad('keep must be a list');
  const want = new Set(keep.map(String).filter((n) => NOTE_FILE.test(n)));
  const dir = path.join(notesDir(req.vault), 'files');
  let removed = 0;
  for (const n of await fs.promises.readdir(dir).catch(() => [])) {
    if (NOTE_FILE.test(n) && !want.has(n)) { await fs.promises.unlink(path.join(dir, n)).catch(() => {}); removed++; }
  }
  res.json({ removed });
}));

// ---------- saved passwords (2.18.0) ----------
// The app's password manager (it only works inside the app's own browser) keeps every login in one index, sealed
// with the backup key on the phone: the server stores the bytes and can't read them. Each device merges the others'
// copy into its own before sending, and a send names the version it started from: if another device sent its copy
// in between, it's turned down (409) so the device brings that one in first and no edit is lost.
//  GET  /api/sync/passwords              → { at: version | null, size }
//  GET  /api/sync/passwords/index        → the sealed index
//  PUT  /api/sync/passwords/index?base=N → replace it, when N is still the current version → { at }
function passwordsFile(vault) {
  if (!/^[a-z0-9_-]{1,40}$/i.test(String(vault))) throw bad('Bad vault');
  return path.join(MEDIA_DIR, 'passwords', `${vault}.enc`);
}
const pwLocks = new Map();
function withPwLock(vault, fn) {
  const prev = pwLocks.get(vault) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  pwLocks.set(vault, run.finally(() => { if (pwLocks.get(vault) === run) pwLocks.delete(vault); }).catch(() => {}));
  return run;
}
syncRouter.get('/passwords', ah(async (req, res) => {
  let size = 0;
  try { size = (await fs.promises.stat(passwordsFile(req.vault))).size; } catch { /* none yet */ }
  res.json({ at: size ? (getSetting(`e2e.passwordsAt.${req.vault}`) || null) : null, size });
}));
syncRouter.get('/passwords/index', ah(async (req, res) => {
  const f = passwordsFile(req.vault);
  if (!fs.existsSync(f)) return res.status(404).json({ error: 'No passwords backed up yet' });
  res.set('Cache-Control', 'no-store');
  res.sendFile(f);
}));
syncRouter.put('/passwords/index', ah(async (req, res) => {
  needKey(req);
  const base = Number(req.query.base || 0);
  await withPwLock(req.vault, async () => {
    if (req.destroyed) return;   // the device gave up while waiting its turn
    const f = passwordsFile(req.vault);
    const cur = fs.existsSync(f) ? Number(getSetting(`e2e.passwordsAt.${req.vault}`) || 0) : 0;
    if (cur && base !== cur) { req.resume(); res.status(409).json({ error: 'Another device changed the passwords first', at: cur }); return; }
    await storeSealed(req, f, 64 * 1024 ** 2);
    const at = Math.max(now(), cur + 1);
    setSetting(`e2e.passwordsAt.${req.vault}`, at);
    emit(req.vault, 'passwords');
    res.json({ at });
  });
}));
