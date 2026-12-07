import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import express from 'express';
import { ZipArchive } from 'archiver';
import { db, getSetting, now } from '../db.js';
import { ah, bad, notFound, safeName, rmrf, HttpError } from '../util.js';
import sharp from 'sharp';
import { originalPath, thumbPath, copyPath, sendFile, decryptRange, sub, keyLoaded, withItem } from '../storage.js';
import { mimeFor, safariCanShow } from '../mediatools.js';
import { hlsPlaylist, getSegment, stopHls, queueConvert, convertPending, SEG } from '../transcode.js';
import { resolveDest, linkMedia } from '../importer.js';
import { DIRS } from '../config.js';

export const mediaRouter = express.Router();

// ---------- helpers ----------
// end-to-end items (encrypted = 2) were encrypted on the iPhone; only the app can open them
const sealedErr = () => new HttpError(409, 'This item is end-to-end encrypted. Unlock it with your recovery key (Home → Unlock iPhone Backups).', 'e2e');
/** tells the page's decryption worker where the sealed bytes are and what they are */
const sealedHeaders = (res, m) => { res.setHeader('X-Stash-Sealed', '1'); res.setHeader('X-Stash-Mime', m.mime || 'application/octet-stream'); };
let sealedPng = null;
async function sealedThumb() {
  if (sealedPng) return sealedPng;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320"><rect width="320" height="320" fill="#1c1c22"/>
    <g fill="none" stroke="#8e8cf0" stroke-width="14" stroke-linecap="round"><path d="M125 150v-28a35 35 0 0 1 70 0v28"/></g>
    <rect x="108" y="146" width="104" height="80" rx="16" fill="#8e8cf0"/>
    <text x="160" y="268" font-family="Helvetica, Arial, sans-serif" font-size="22" fill="#9a9aa6" text-anchor="middle">Encrypted on iPhone</text></svg>`;
  sealedPng = await sharp(Buffer.from(svg)).jpeg({ quality: 80 }).toBuffer();
  return sealedPng;
}

let keyPng = null;
/** server-encrypted items while the server's key isn't loaded (after a restart, until you sign in) */
async function keyLockedThumb() {
  if (keyPng) return keyPng;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320"><rect width="320" height="320" fill="#1c1c22"/>
    <g fill="none" stroke="#ff9f0a" stroke-width="14" stroke-linecap="round"><path d="M125 150v-28a35 35 0 0 1 70 0v28"/></g>
    <rect x="108" y="146" width="104" height="80" rx="16" fill="#ff9f0a"/>
    <text x="160" y="268" font-family="Helvetica, Arial, sans-serif" font-size="22" fill="#9a9aa6" text-anchor="middle">Sign in to unlock</text></svg>`;
  keyPng = await sharp(Buffer.from(svg)).jpeg({ quality: 80 }).toBuffer();
  return keyPng;
}

export function getMedia(req, id) {
  const m = db.prepare('SELECT * FROM media WHERE id = ? AND vault = ?').get(Number(id), req.vault);
  if (!m) throw notFound();
  return m;
}

const compact = (m) => ({
  id: m.id, k: m.kind, w: m.width, h: m.height, d: m.duration ? Math.round(m.duration) : 0, f: m.favorite,
  t: m.taken_at, a: m.added_at, v: m.thumb_v, x: m.deleted_at || undefined,
  e: m.encrypted === 2 ? 1 : undefined,   // end-to-end: the browser decrypts it with the recovery key
});

export function scopeSql(scope, vault) {
  const where = ['m.vault = ?']; const params = [vault]; let join = '';
  const [kind, arg] = String(scope || 'all').split(':');
  if (kind === 'trash') where.push('m.deleted_at IS NOT NULL');
  else where.push('m.deleted_at IS NULL', 'm.live_hidden = 0');
  switch (kind) {
    case 'favorites': where.push('m.favorite = 1'); break;
    case 'videos': where.push("m.kind = 'video'"); break;
    case 'photos': where.push("m.kind IN ('image','live')"); break;
    case 'gifs': where.push("m.kind = 'gif'"); break;
    case 'live': where.push("m.kind = 'live'"); break;
    case 'recent': where.push('m.added_at > ?'); params.push(now() - 30 * 86400_000); break;
    case 'browser': where.push("m.source = 'browser'"); break;
    case 'tracker': where.push("m.source = 'tracker'"); break;
    case 'album': join = 'JOIN album_media am ON am.media_id = m.id'; where.push('am.album_id = ?'); params.push(Number(arg)); break;
    case 'performer': join = 'JOIN media_performers mp ON mp.media_id = m.id'; where.push('mp.performer_id = ?'); params.push(Number(arg)); break;
    case 'tag': join = 'JOIN media_tags mt ON mt.media_id = m.id'; where.push('mt.tag_id = ?'); params.push(Number(arg)); break;
    case 'untagged': where.push('NOT EXISTS (SELECT 1 FROM media_performers x WHERE x.media_id = m.id)', 'NOT EXISTS (SELECT 1 FROM media_tags y WHERE y.media_id = m.id)'); break;
    case 'ids': {
      const ids = String(arg || '').split(',').map(Number).filter(Boolean).slice(0, 5000);
      where.push(`m.id IN (${ids.map(() => '?').join(',') || 'NULL'})`); params.push(...ids); break;
    }
    default: break;
  }
  return { where, params, join };
}

function orderSql(req, scope) {
  const sort = req.query.sort || (String(scope).startsWith('trash') ? 'deleted' : getSetting('library.sort'));
  const dir = req.query.order === 'asc' ? 'ASC' : 'DESC';
  const col = sort === 'taken' ? 'm.taken_at' : sort === 'deleted' ? 'm.deleted_at' : sort === 'name' ? 'm.filename COLLATE NOCASE'
    : sort === 'size' ? 'm.size' : sort === 'duration' ? 'm.duration' : String(scope).startsWith('album:') && sort === 'album' ? 'am.added_at' : 'm.added_at';
  return `ORDER BY ${col} ${dir}, m.id ${dir}`;
}

// ---------- listing ----------
mediaRouter.get('/media', (req, res) => {
  const scope = req.query.scope || 'all';
  const { where, params, join } = scopeSql(scope, req.vault);
  if (req.query.q) { where.push('(m.filename LIKE ? OR m.caption LIKE ?)'); params.push(`%${req.query.q}%`, `%${req.query.q}%`); }
  if (req.query.kind) { where.push('m.kind = ?'); params.push(req.query.kind); }
  const limit = Math.min(Number(req.query.limit) || 100000, 100000);
  const offset = Number(req.query.offset) || 0;
  const rows = db.prepare(`SELECT m.* FROM media m ${join} WHERE ${where.join(' AND ')} ${orderSql(req, scope)} LIMIT ? OFFSET ?`).all(...params, limit, offset);
  res.json({ items: rows.map(compact) });
});

mediaRouter.get('/media/:id', (req, res) => {
  const m = getMedia(req, req.params.id);
  const albums = db.prepare('SELECT a.id, a.name FROM albums a JOIN album_media am ON am.album_id = a.id WHERE am.media_id = ?').all(m.id);
  const performers = db.prepare('SELECT p.id, p.name FROM performers p JOIN media_performers mp ON mp.performer_id = p.id WHERE mp.media_id = ? ORDER BY p.name').all(m.id);
  const tags = db.prepare('SELECT t.id, t.name FROM tags t JOIN media_tags mt ON mt.tag_id = t.id WHERE mt.media_id = ? ORDER BY t.name').all(m.id);
  const live = m.live_video_id ? db.prepare('SELECT id, duration FROM media WHERE id = ?').get(m.live_video_id) : null;
  res.json({
    ...m, sha256: undefined, phash: undefined, uid: undefined, meta: JSON.parse(m.meta || '{}'), albums, performers, tags, live,
    converting: convertPending(m.id),
  });
});

// ---------- files ----------
mediaRouter.get('/media/:id/thumb', ah(async (req, res) => {
  const m = getMedia(req, req.params.id);
  if (m.encrypted === 2) {
    if (req.query.raw === '1') return sendFile(req, res, thumbPath(m), { encrypted: false, mime: 'application/octet-stream' });
    res.setHeader('X-Stash-Sealed', '1'); res.setHeader('X-Stash-Mime', 'image/jpeg');
    res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Cache-Control', 'no-store');
    return res.send(await sealedThumb());
  }
  if (m.encrypted && !keyLoaded()) {
    res.setHeader('X-Stash-Key-Locked', '1'); res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Cache-Control', 'no-store');
    return res.send(await keyLockedThumb());
  }
  await sendFile(req, res, thumbPath(m), { encrypted: m.encrypted, mime: 'image/jpeg' });
}));

/** the stored bytes of an end-to-end item, exactly as the phone sent them */
mediaRouter.get('/media/:id/blob', ah(async (req, res) => {
  const m = getMedia(req, req.params.id);
  if (m.encrypted !== 2) throw notFound();
  await sendFile(req, res, originalPath(m), { encrypted: false, mime: 'application/octet-stream', cache: 'private, no-cache' });
}));

mediaRouter.get('/media/:id/file', ah(async (req, res) => {
  const m = getMedia(req, req.params.id);
  if (m.encrypted === 2) { sealedHeaders(res, m); throw sealedErr(); }
  await sendFile(req, res, originalPath(m), {
    encrypted: m.encrypted, mime: m.mime, filename: m.filename, download: req.query.download === '1',
  });
}));

// Best still image for the viewer: original if the browser can show it, else the JPEG display copy
mediaRouter.get('/media/:id/display', ah(async (req, res) => {
  const m = getMedia(req, req.params.id);
  if (m.encrypted === 2) { sealedHeaders(res, m); throw sealedErr(); }
  const ua = String(req.headers['user-agent'] || '');
  const safari = /Safari/.test(ua) && !/Chrome|Chromium|Android/.test(ua);
  if (m.display_ext && !(safari && safariCanShow(m.ext))) {
    return sendFile(req, res, copyPath(m, m.display_ext), { encrypted: m.encrypted, mime: 'image/jpeg' });
  }
  await sendFile(req, res, originalPath(m), { encrypted: m.encrypted, mime: m.mime });
}));

mediaRouter.get('/media/:id/copy', ah(async (req, res) => {
  const m = getMedia(req, req.params.id);
  if (!m.has_copy || m.encrypted === 2) throw notFound();
  await sendFile(req, res, copyPath(m, 'mp4'), { encrypted: m.encrypted, mime: 'video/mp4' });
}));

mediaRouter.get('/media/:id/playback', (req, res) => {
  let m = getMedia(req, req.params.id);
  if (m.kind === 'live' && req.query.live === '1') {
    // the moving part of a Live Photo (it can be missing, or removed since)
    m = m.live_video_id ? db.prepare('SELECT * FROM media WHERE id = ? AND vault = ?').get(m.live_video_id, m.vault) : null;
    if (!m) return res.status(404).json({ error: 'This Live Photo has no video' });
  }
  if (m.encrypted === 2) return res.json({ mode: 'direct', url: `/api/media/${m.id}/file`, mime: m.mime, sealed: true });
  const sid = String(req.query.sid || 'x').replace(/[^a-zA-Z0-9]/g, '').slice(0, 24) || 'x';
  if (m.playable === 1) return res.json({ mode: 'direct', url: `/api/media/${m.id}/file`, mime: m.mime });
  if (m.has_copy) return res.json({ mode: 'direct', url: `/api/media/${m.id}/copy`, mime: 'video/mp4' });
  if (m.playable === 2) queueConvert(m.id); // cheap remux in background for next time
  res.json({ mode: 'hls', url: `/api/media/${m.id}/hls/${sid}/main.m3u8`, segment: SEG });
});

mediaRouter.get('/media/:id/hls/:sid/main.m3u8', (req, res) => {
  const m = getMedia(req, req.params.id);
  // end-to-end items are sealed on the phone: the server can't play them, so there's nothing to stream
  if (m.encrypted === 2) throw new HttpError(404, 'Not found');
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.setHeader('Cache-Control', 'no-store');
  res.send(hlsPlaylist(m));
});

mediaRouter.get('/media/:id/hls/:sid/seg/:n.ts', ah(async (req, res) => {
  const m = getMedia(req, req.params.id);
  const file = await getSegment(m, req.params.sid, Number(req.params.n));
  res.setHeader('Content-Type', 'video/mp2t');
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}));

mediaRouter.delete('/media/:id/hls/:sid', (req, res) => { const m = getMedia(req, req.params.id); stopHls(m.id, req.params.sid); res.json({ ok: true }); });

// ---------- edits ----------
mediaRouter.patch('/media/:id', (req, res) => {
  const m = getMedia(req, req.params.id);
  const b = req.body || {};
  if (b.filename !== undefined) {
    let name = safeName(b.filename);
    if (!path.extname(name)) name += `.${m.ext}`;
    db.prepare('UPDATE media SET filename = ? WHERE id = ?').run(name, m.id);
  }
  if (b.caption !== undefined) db.prepare('UPDATE media SET caption = ? WHERE id = ?').run(String(b.caption).slice(0, 2000), m.id);
  if (b.favorite !== undefined) db.prepare('UPDATE media SET favorite = ? WHERE id = ?').run(b.favorite ? 1 : 0, m.id);
  if (b.taken_at !== undefined) db.prepare('UPDATE media SET taken_at = ? WHERE id = ?').run(Number(b.taken_at), m.id);
  res.json({ ok: true });
});

function idsFor(req) {
  const ids = (req.body?.ids || []).map(Number).filter(Boolean);
  if (!ids.length) throw bad('No items selected');
  const own = db.prepare(`SELECT id FROM media WHERE vault = ? AND id IN (${ids.map(() => '?').join(',')})`).all(req.vault, ...ids).map((r) => r.id);
  return own;
}
export const withLive = (ids) => {
  const extra = ids.length ? db.prepare(`SELECT live_video_id FROM media WHERE live_video_id IS NOT NULL AND id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((r) => r.live_video_id) : [];
  return [...ids, ...extra];
};

export async function deleteMediaFiles(m) {
  // both places an item's files can be (a move that finished just before this would have put them in the other one)
  const other = { ...m, location: m.location === 'library' ? 'appdata' : 'library' };
  const files = [originalPath(m), thumbPath(m), copyPath(m, 'mp4'), copyPath(m, 'jpg'), originalPath(other), copyPath(other, 'mp4'), copyPath(other, 'jpg')];
  for (const f of new Set(files)) await fs.promises.unlink(f).catch(() => {});
}

export async function purgeMedia(ids) {
  // rows first (one transaction), files after: a crash in between leaves stray files, never rows pointing at nothing
  const gone = [];
  db.transaction(() => {
    for (const id of ids) {
      const m = db.prepare('SELECT * FROM media WHERE id = ?').get(id);
      if (!m) continue;
      db.prepare('DELETE FROM media WHERE id = ?').run(id);
      db.prepare('UPDATE albums SET cover_media_id = NULL WHERE cover_media_id = ?').run(id);
      db.prepare('UPDATE performers SET cover_media_id = NULL WHERE cover_media_id = ?').run(id);
      gone.push(m);
    }
  })();
  // after any move/encryption/convert of the item finishes (they re-read the item and see it's gone)
  for (const m of gone) await withItem(m.id, () => deleteMediaFiles(m));
}

mediaRouter.post('/media/bulk', ah(async (req, res) => {
  const ids = idsFor(req);
  const q = (sql, list = ids) => { const st = db.prepare(sql); db.transaction(() => list.forEach((id) => st.run(id)))(); };
  switch (req.body.action) {
    case 'favorite': q('UPDATE media SET favorite = 1 WHERE id = ?'); break;
    case 'unfavorite': q('UPDATE media SET favorite = 0 WHERE id = ?'); break;
    case 'trash': { const t = now(); const st = db.prepare('UPDATE media SET deleted_at = ? WHERE id = ?'); db.transaction(() => withLive(ids).forEach((id) => st.run(t, id)))(); break; }
    case 'restore': q('UPDATE media SET deleted_at = NULL WHERE id = ?', withLive(ids)); break;
    case 'delete': await purgeMedia(withLive(ids)); break;
    case 'convert': ids.forEach((id) => {
      const m = db.prepare('SELECT kind, playable, has_copy FROM media WHERE id = ?').get(id);
      if (m.kind === 'video' && m.playable !== 1 && !m.has_copy) queueConvert(id);
    }); break;
    case 'remove-copy': for (const id of ids) {
      const m = db.prepare('SELECT * FROM media WHERE id = ?').get(id);
      await fs.promises.unlink(copyPath(m, 'mp4')).catch(() => {});
      db.prepare('UPDATE media SET has_copy = 0 WHERE id = ?').run(id);
    } break;
    default: throw bad('Unknown action');
  }
  res.json({ ok: true, count: ids.length });
}));

mediaRouter.post('/trash/empty', ah(async (req, res) => {
  const ids = db.prepare('SELECT id FROM media WHERE vault = ? AND deleted_at IS NOT NULL').all(req.vault).map((r) => r.id);
  await purgeMedia(ids);
  res.json({ ok: true, count: ids.length });
}));

export async function purgeOldTrash() {
  const days = Number(getSetting('library.trashDays')) || 30;
  const ids = db.prepare('SELECT id FROM media WHERE deleted_at IS NOT NULL AND deleted_at < ?').all(now() - days * 86400_000).map((r) => r.id);
  if (ids.length) await purgeMedia(ids);
}

/** Assign albums / performers / tags to many items */
mediaRouter.post('/media/assign', (req, res) => {
  const ids = idsFor(req);
  const b = req.body;
  const dest = resolveDest(req.vault, { albumIds: b.albumIds, newAlbumName: b.newAlbumName, newAlbumParentId: b.newAlbumParentId, performerIds: b.performerIds, newPerformers: b.newPerformers, tags: b.tags });
  db.transaction(() => {
    if (b.performerMode === 'set') for (const id of ids) db.prepare('DELETE FROM media_performers WHERE media_id = ?').run(id);
    if (b.performerMode === 'remove') {
      for (const id of ids) for (const p of dest.performerIds) db.prepare('DELETE FROM media_performers WHERE media_id = ? AND performer_id = ?').run(id, p);
      dest.performerIds = [];
    }
    if (b.tagMode === 'set') for (const id of ids) db.prepare('DELETE FROM media_tags WHERE media_id = ?').run(id);
    if (b.tagMode === 'remove') {
      for (const id of ids) for (const name of dest.tags) db.prepare('DELETE FROM media_tags WHERE media_id = ? AND tag_id = (SELECT id FROM tags WHERE vault = ? AND name = ?)').run(id, req.vault, name);
      dest.tags = [];
    }
    if (b.removeAlbumId) for (const id of ids) db.prepare('DELETE FROM album_media WHERE album_id = ? AND media_id = ?').run(Number(b.removeAlbumId), id);
    for (const id of ids) linkMedia(req.vault, id, dest);
  })();
  res.json({ ok: true, ...dest });
});

// ---------- download ----------
// GET with ?ids=…, or POST with a form field `ids` for big selections (thousands of ids don't fit in a web address)
const downloadHandler = ah(async (req, res) => {
  if (req.method === 'POST') req.query = { ...req.query, ids: req.body?.ids, name: req.body?.name };
  const ids = String(req.query.ids || '').split(',').map(Number).filter(Boolean);
  const rows = ids.map((id) => db.prepare('SELECT * FROM media WHERE id = ? AND vault = ?').get(id, req.vault)).filter((m) => m && m.encrypted !== 2);
  if (!rows.length) throw ids.length ? sealedErr() : notFound();
  if (rows.length === 1) {
    const m = rows[0];
    return sendFile(req, res, originalPath(m), { encrypted: m.encrypted, mime: m.mime, filename: m.filename, download: true, cache: 'no-store' });
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName(req.query.name || 'Photos')}.zip"`);
  const zip = new ZipArchive({ store: true, zlib: { level: 0 } });
  zip.on('error', (e) => res.destroy(e));
  zip.pipe(res);
  const used = new Set();
  for (const m of rows) {
    let name = m.filename; let i = 1;
    while (used.has(name.toLowerCase())) { const p = path.parse(m.filename); name = `${p.name} (${i++})${p.ext}`; }
    used.add(name.toLowerCase());
    if (m.encrypted) {
      const { Readable } = await import('node:stream');
      zip.append(Readable.from(decryptRange(originalPath(m))), { name, date: new Date(m.taken_at || m.added_at) });
    } else zip.file(originalPath(m), { name, date: new Date(m.taken_at || m.added_at) });
  }
  zip.finalize();
});
mediaRouter.get('/download', downloadHandler);
mediaRouter.post('/download', express.urlencoded({ extended: false, limit: '2mb' }), downloadHandler);

// ---------- renamer ----------
const pad = (n, w) => String(n).padStart(w, '0');
function fmtDate(t, f = 'YYYY-MM-DD') {
  const d = new Date(t || 0);
  return f.replace('YYYY', d.getFullYear()).replace('MM', pad(d.getMonth() + 1, 2)).replace('DD', pad(d.getDate(), 2))
    .replace('HH', pad(d.getHours(), 2)).replace('mm', pad(d.getMinutes(), 2)).replace('ss', pad(d.getSeconds(), 2));
}
function resLabel(m) {
  const s = Math.min(m.width || 0, m.height || 0);
  if (!s) return '';
  if (s >= 2000) return '4K'; if (s >= 1400) return '1440p'; if (s >= 1000) return '1080p'; if (s >= 700) return '720p'; return `${s}p`;
}
function renderName(m, b, index) {
  const stem = path.parse(m.filename).name;
  let out;
  if (b.mode === 'replace') {
    try {
      if (String(b.find || '').length > 200) throw bad('Find text is too long');
      const re = b.regex ? new RegExp(b.find || '', b.caseSensitive ? 'g' : 'gi') : new RegExp(String(b.find || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), b.caseSensitive ? 'g' : 'gi');
      // a pattern can be written to run for hours; it gets a moment per name, or the rename stops
      out = b.find ? vm.runInNewContext('s.replace(re, r)', { s: stem, re, r: String(b.replace || '') }, { timeout: 100 }) : stem;
    } catch (e) {
      if (e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw bad('That pattern takes too long. Try a simpler one.');
      throw bad('Invalid regular expression');
    }
  } else {
    const performers = db.prepare('SELECT p.name FROM performers p JOIN media_performers mp ON mp.performer_id = p.id WHERE mp.media_id = ? ORDER BY p.name').all(m.id).map((r) => r.name);
    const albums = db.prepare('SELECT a.name FROM albums a JOIN album_media am ON am.album_id = a.id WHERE am.media_id = ?').all(m.id).map((r) => r.name);
    const tags = db.prepare('SELECT t.name FROM tags t JOIN media_tags mt ON mt.tag_id = t.id WHERE mt.media_id = ? ORDER BY t.name').all(m.id).map((r) => r.name);
    const dur = m.duration ? `${Math.floor(m.duration / 60)}m${pad(Math.round(m.duration % 60), 2)}s` : '';
    out = String(b.pattern || '{name}').replace(/\{(\w+)(?::([^}]*))?\}/g, (all, tok, arg) => {
      switch (tok) {
        case 'name': return stem;
        case 'n': return pad((Number(b.start) || 1) + index, Math.min(10, Math.max(1, Number(arg) || 1)));
        case 'performer': return performers[0] || '';
        case 'performers': return performers.join(arg || ', ');
        case 'album': return albums[0] || '';
        case 'tags': return tags.join(arg || ' ');
        case 'tag': return tags[0] || '';
        case 'date': case 'added': return fmtDate(m.added_at, arg);
        case 'taken': return fmtDate(m.taken_at, arg);
        case 'res': return resLabel(m);
        case 'w': return m.width || '';
        case 'h': return m.height || '';
        case 'duration': return dur;
        case 'source': return m.source_name || m.source || '';
        case 'kind': return m.kind;
        case 'id': return m.id;
        default: return all;
      }
    });
    out = out.replace(/\s*-\s*-\s*/g, ' - ').replace(/\(\s*\)|\[\s*\]/g, '').replace(/\s+/g, ' ').replace(/^[\s\-_.]+|[\s\-_.]+$/g, '');
  }
  if (b.case === 'lower') out = out.toLowerCase();
  else if (b.case === 'upper') out = out.toUpperCase();
  else if (b.case === 'title') out = out.toLowerCase().replace(/(^|[\s\-_(])(\p{L})/gu, (a, p, c) => p + c.toUpperCase());
  if (b.spaces === 'dots') out = out.replace(/\s+/g, '.');
  else if (b.spaces === 'underscores') out = out.replace(/\s+/g, '_');
  else if (b.spaces === 'spaces') out = out.replace(/[._]+/g, ' ');
  return safeName(`${out || stem}.${m.ext}`);
}

mediaRouter.post('/rename/preview', (req, res) => {
  const ids = idsFor(req).slice(0, 2000);
  const order = (req.body.ids || []).map(Number);
  ids.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  res.json(ids.map((id, i) => { const m = db.prepare('SELECT * FROM media WHERE id = ?').get(id); return { id, from: m.filename, to: renderName(m, req.body, i) }; }));
});
mediaRouter.post('/rename/apply', (req, res) => {
  const ids = idsFor(req);
  const order = (req.body.ids || []).map(Number);
  ids.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  db.transaction(() => ids.forEach((id, i) => {
    const m = db.prepare('SELECT * FROM media WHERE id = ?').get(id);
    db.prepare('UPDATE media SET filename = ? WHERE id = ?').run(renderName(m, req.body, i), id);
  }))();
  res.json({ ok: true, count: ids.length });
});

// ---------- duplicates ----------
function popcount64(hexA, hexB) {
  let x = BigInt('0x' + hexA) ^ BigInt('0x' + hexB); let c = 0;
  while (x) { x &= x - 1n; c++; }
  return c;
}
mediaRouter.get('/duplicates', (req, res) => {
  const threshold = Math.min(7, Math.max(0, Number(req.query.threshold ?? getSetting('library.dupThreshold'))));
  const rows = db.prepare("SELECT id, sha256, phash, kind, size, width, height, added_at, filename FROM media WHERE vault = ? AND deleted_at IS NULL AND live_hidden = 0").all(req.vault);
  const parent = new Map(rows.map((r) => [r.id, r.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  const exact = new Map();
  for (const r of rows) { const k = r.sha256; if (exact.has(k)) union(exact.get(k), r.id); else exact.set(k, r.id); }
  if (threshold > 0) {
    const buckets = new Map();
    for (const r of rows) {
      if (!r.phash || r.phash === '0000000000000000' || r.phash === 'ffffffffffffffff') continue;
      for (let band = 0; band < 8; band++) {
        const key = `${band}:${r.kind === 'video' ? 'v' : 'i'}:${r.phash.slice(band * 2, band * 2 + 2)}`;
        const list = buckets.get(key) || []; list.push(r); buckets.set(key, list);
      }
    }
    for (const list of buckets.values()) {
      if (list.length < 2 || list.length > 400) continue; // skip degenerate buckets (blank frames etc.)
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        if (find(list[i].id) === find(list[j].id)) continue;
        if (popcount64(list[i].phash, list[j].phash) <= threshold) union(list[i].id, list[j].id);
      }
    }
  }
  const groups = new Map();
  for (const r of rows) { const k = find(r.id); const g = groups.get(k) || []; g.push(r); groups.set(k, g); }
  const out = [...groups.values()].filter((g) => g.length > 1).map((g) => {
    g.sort((a, b) => (b.width * b.height - a.width * a.height) || (b.size - a.size));
    return { exact: g.every((x) => x.sha256 === g[0].sha256), items: g.map((x) => ({ id: x.id, k: x.kind, w: x.width, h: x.height, size: x.size, name: x.filename, a: x.added_at })) };
  });
  res.json(out);
});

mediaRouter.post('/duplicates/merge', ah(async (req, res) => {
  const keep = getMedia(req, req.body.keepId);
  const asked = (req.body.removeIds || []).map(Number).filter((id) => Number.isInteger(id) && id !== keep.id).slice(0, 2000);
  const remove = asked.length ? db.prepare(`SELECT id FROM media WHERE vault = ? AND id IN (${asked.map(() => '?').join(',')})`).all(req.vault, ...asked).map((r) => r.id) : [];
  db.transaction(() => {
    for (const id of remove) {
      db.prepare('INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) SELECT album_id, ?, added_at FROM album_media WHERE media_id = ?').run(keep.id, id);
      db.prepare('INSERT OR IGNORE INTO media_performers (media_id, performer_id) SELECT ?, performer_id FROM media_performers WHERE media_id = ?').run(keep.id, id);
      db.prepare('INSERT OR IGNORE INTO media_tags (media_id, tag_id) SELECT ?, tag_id FROM media_tags WHERE media_id = ?').run(keep.id, id);
      const o = db.prepare('SELECT favorite FROM media WHERE id = ? AND vault = ?').get(id, req.vault);
      if (o?.favorite) db.prepare('UPDATE media SET favorite = 1 WHERE id = ?').run(keep.id);
      db.prepare('UPDATE media SET deleted_at = ? WHERE id = ? AND vault = ?').run(now(), id, req.vault);
    }
  })();
  res.json({ ok: true });
}));

// ---------- stats ----------
mediaRouter.get('/stats', ah(async (req, res) => {
  const s = db.prepare(`SELECT COUNT(*) total, SUM(size) bytes, SUM(kind='video') videos, SUM(kind IN ('image','live')) photos, SUM(kind='gif') gifs,
    SUM(has_copy) copies, SUM(encrypted > 0) encrypted FROM media WHERE vault = ? AND live_hidden = 0 AND deleted_at IS NULL`).get(req.vault);
  const trash = db.prepare('SELECT COUNT(*) c, SUM(size) b FROM media WHERE vault = ? AND deleted_at IS NOT NULL').get(req.vault);
  res.json({ ...s, trash: trash.c, trashBytes: trash.b || 0 });
}));

// internal: decrypted raw stream for ffmpeg (localhost + token only)
export function internalRaw(req, res, next) {
  const { INTERNAL_TOKEN } = req.app.locals;
  const ip = req.socket.remoteAddress || '';
  if (req.query.k !== INTERNAL_TOKEN || !/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(ip)) return res.status(403).end();
  const m = db.prepare('SELECT * FROM media WHERE id = ?').get(Number(req.params.id));
  if (!m || m.encrypted === 2) return res.status(404).end();
  sendFile(req, res, originalPath(m), { encrypted: m.encrypted, mime: m.mime, cache: 'no-store' }).catch(next);
}

export { sub, DIRS, rmrf };
