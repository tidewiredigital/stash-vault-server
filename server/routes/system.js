import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db, getSetting, setSetting, allPublicSettings, DEFAULT_SETTINGS, now } from '../db.js';
import { ah, bad, randomId, walk, rmrf, HttpError } from '../util.js';
import { DIRS, IMPORT_DIR, MEDIA_DIR, CACHE_DIR, VERSION, CONFIG_DIR, DOWNLOADS_DIR } from '../config.js';
import { importMany, resolveDest, isMediaName, isArchiveName } from '../importer.js';
import { startActivity, listActivity, clearActivity } from '../activity.js';
import { detectHw, cleanupHlsDir, queueConvert } from '../transcode.js';
import { verifySecret } from '../auth.js';
import { createKey, loadKeyWithPassword, encryptionConfigured, keyLoaded, encryptFile, decryptToFile, originalPath, thumbPath, copyPath } from '../storage.js';
import { ICONS } from '../branding.js';
import { listQuarantine, deleteQuarantined, QUARANTINE_DAYS } from '../quarantine.js';

export const systemRouter = express.Router();
const mainOnly = (req) => { if (req.vault !== 'main') throw new HttpError(404, 'Not found'); };

// ---------- chunked uploads ----------
const uploads = new Map();
const CHUNK = 8 * 1024 * 1024;

systemRouter.post('/upload/init', ah(async (req, res) => {
  const { name, size, lastModified } = req.body || {};
  if (!name) throw bad('name required');
  const id = randomId(12);
  const file = path.join(DIRS.uploads, id);
  await fs.promises.writeFile(file, '');
  uploads.set(id, { id, file, name: String(name), size: Number(size) || 0, mtime: Number(lastModified) || null, vault: req.vault, created: now() });
  res.json({ id, chunk: CHUNK });
}));

systemRouter.put('/upload/:id', express.raw({ type: '*/*', limit: '20mb' }), ah(async (req, res) => {
  const u = uploads.get(req.params.id);
  if (!u || u.vault !== req.vault) throw bad('Unknown upload');
  const offset = Number(req.query.offset) || 0;
  const fh = await fs.promises.open(u.file, 'r+');
  try { await fh.write(req.body, 0, req.body.length, offset); } finally { await fh.close(); }
  res.json({ ok: true });
}));

systemRouter.post('/upload/:id/complete', ah(async (req, res) => {
  const u = uploads.get(req.params.id);
  if (!u || u.vault !== req.vault) throw bad('Unknown upload');
  uploads.delete(u.id);
  const dest = resolveDest(req.vault, req.body?.dest || {});
  const r = await importMany([{ path: u.file, name: u.name, mode: 'move', mtime: u.mtime }], { vault: req.vault, dest, mode: 'move', source: 'upload' });
  await fs.promises.unlink(u.file).catch(() => {});
  if (r.failed && !r.imported && !r.duplicates && !r.quarantined.length) throw bad(r.errors[0] || 'Import failed');
  res.json(r);
}));

setInterval(() => { // stale upload cleanup
  for (const [id, u] of uploads) if (now() - u.created > 6 * 3600_000) { uploads.delete(id); fs.promises.unlink(u.file).catch(() => {}); }
}, 3600_000).unref();

// ---------- import folder ----------
systemRouter.get('/import/folder', ah(async (req, res) => {
  mainOnly(req);
  const files = await walk(IMPORT_DIR);
  const media = files.filter((f) => isMediaName(f) || isArchiveName(f));
  let bytes = 0;
  for (const f of media) bytes += (await fs.promises.stat(f).catch(() => ({ size: 0 }))).size;
  res.json({ path: IMPORT_DIR, exists: fs.existsSync(IMPORT_DIR), count: media.length, bytes });
}));

systemRouter.post('/import/folder/run', ah(async (req, res) => {
  mainOnly(req);
  const deleteAfter = req.body?.deleteAfter ?? getSetting('import.deleteAfter');
  const folderAlbums = req.body?.folderAlbums ?? getSetting('import.folderAlbums');
  const files = (await walk(IMPORT_DIR)).filter((f) => isMediaName(f) || isArchiveName(f));
  if (!files.length) throw bad('The import folder is empty');
  const act = startActivity(req.vault, 'import', `Importing ${files.length} files from import folder`);
  res.json({ ok: true, activity: act.a.id });
  // group by top-level subfolder → album
  const groups = new Map();
  for (const f of files) {
    const rel = path.relative(IMPORT_DIR, f);
    const top = folderAlbums && rel.includes(path.sep) ? rel.split(path.sep)[0] : '';
    groups.set(top, [...(groups.get(top) || []), f]);
  }
  let done = 0; const total = files.length; const summary = { imported: 0, duplicates: 0, failed: 0 };
  for (const [album, list] of groups) {
    const dest = resolveDest(req.vault, { ...(req.body?.dest || {}), ...(album ? { newAlbumName: album } : {}) });
    const r = await importMany(list.map((p) => ({ path: p, name: path.basename(p) })), { vault: req.vault, dest, mode: deleteAfter ? 'move' : 'copy', source: 'import' },
      () => act.update({ progress: (++done) / total, detail: `${done} / ${total}` }));
    summary.imported += r.imported; summary.duplicates += r.duplicates; summary.failed += r.failed; summary.quarantined = (summary.quarantined || 0) + r.quarantined.length;
    // an archive goes only once it extracted and everything in it imported (any failure in the group keeps them all,
    // since the continuation volumes of a multi-part archive can't be told apart per archive)
    if (deleteAfter && !r.failedArchives.length) for (const p of list) if (isArchiveName(p)) await fs.promises.unlink(p).catch(() => {});
  }
  act.done(`${summary.imported} imported, ${summary.duplicates} duplicates, ${summary.failed} failed${summary.quarantined ? `, ${summary.quarantined} quarantined` : ''}`);
}));

// ---------- activity ----------
systemRouter.get('/activity', (req, res) => res.json(listActivity(req.vault)));
systemRouter.delete('/activity', (req, res) => { clearActivity(req.vault); res.json({ ok: true }); });

// ---------- settings ----------
systemRouter.get('/settings', (req, res) => {
  const s = allPublicSettings();
  if (req.vault !== 'main') return res.json({ 'app.theme': s['app.theme'], 'library.sort': s['library.sort'], 'library.showDurations': s['library.showDurations'], 'split.auto': s['split.auto'], 'split.direction': s['split.direction'] });
  res.json({ ...s, icons: Object.fromEntries(Object.entries(ICONS).map(([k, v]) => [k, v.label])) });
});

const DECOY_ALLOWED = new Set(['app.theme', 'split.auto', 'split.direction', 'library.sort', 'library.showDurations']);
systemRouter.patch('/settings', ah(async (req, res) => {
  for (const [k, v] of Object.entries(req.body || {})) {
    if (!(k in DEFAULT_SETTINGS) || k === 'library.encrypt') continue;
    if (req.vault !== 'main' && !DECOY_ALLOWED.has(k)) continue;
    if (k.endsWith('.password') && /^•+$/.test(String(v))) continue;   // the masked value shown in forms
    // a new address for a service never inherits its saved password (it would be sent to the new address)
    if (k.endsWith('.url')) {
      const pw = k.replace(/\.url$/, '.password');
      if (pw in DEFAULT_SETTINGS && String(v) !== String(getSetting(k) || '') && !(pw in (req.body || {}) && !/^•+$/.test(String(req.body[pw])))) setSetting(pw, '');
    }
    setSetting(k, v);
    if (k === 'playback.hwaccel') detectHw(true);
  }
  res.json({ ok: true });
}));

systemRouter.post('/settings/icon', express.raw({ type: 'image/*', limit: '10mb' }), ah(async (req, res) => {
  mainOnly(req);
  const sharp = (await import('sharp')).default;
  await sharp(req.body).resize(512, 512, { fit: 'cover' }).png().toFile(path.join(DIRS.branding, 'custom.png'));
  setSetting('app.icon', 'custom');
  res.json({ ok: true });
}));

// ---------- encryption at rest ----------
let encJob = null;
systemRouter.get('/settings/encryption', (req, res) => {
  mainOnly(req);
  const counts = db.prepare('SELECT SUM(encrypted > 0) enc, COUNT(*) total, SUM(encrypted = 2) e2e FROM media').get();
  res.json({ enabled: !!getSetting('library.encrypt'), configured: encryptionConfigured(), keyLoaded: keyLoaded(), running: !!encJob, ...counts });
});

systemRouter.post('/settings/encryption', ah(async (req, res) => {
  mainOnly(req);
  const { enable, password } = req.body || {};
  if (!verifySecret(password || '', getSetting('auth.passwordHash'))) throw bad('Password is incorrect');
  if (encJob) throw bad('An encryption job is already running');
  if (enable) {
    if (!encryptionConfigured()) createKey(password); else if (!keyLoaded()) loadKeyWithPassword(password);
    setSetting('library.encrypt', true);
  } else {
    if (!keyLoaded()) loadKeyWithPassword(password);
    setSetting('library.encrypt', false);
  }
  const target = enable ? 1 : 0;
  const rows = db.prepare('SELECT * FROM media WHERE encrypted != ? AND encrypted != 2').all(target);
  // nothing to convert (e.g. everything is already end-to-end encrypted): no "Encrypting 0 items" in Activity
  if (!rows.length) return res.json({ ok: true, count: 0 });
  const act = startActivity('main', 'encrypt', `${enable ? 'Encrypting' : 'Decrypting'} ${rows.length} items`);
  encJob = act;
  res.json({ ok: true, count: rows.length });
  let i = 0;
  try {
    for (const m of rows) {
      const files = [[originalPath(m), originalPath({ ...m, encrypted: target })], [thumbPath(m), thumbPath({ ...m, encrypted: target })],
        [copyPath(m, 'mp4'), copyPath({ ...m, encrypted: target }, 'mp4')], [copyPath(m, 'jpg'), copyPath({ ...m, encrypted: target }, 'jpg')]];
      for (const [from, to] of files) {
        if (!fs.existsSync(from)) continue;
        if (target) await encryptFile(from, to); else await decryptToFile(from, to);
        await fs.promises.unlink(from);
      }
      db.prepare('UPDATE media SET encrypted = ? WHERE id = ?').run(target, m.id);
      act.update({ progress: ++i / rows.length, detail: `${i} / ${rows.length}` });
    }
    act.done();
  } catch (e) { act.fail(e); } finally { encJob = null; }
}));

// ---------- system ----------
async function dirSize(d) {
  let total = 0;
  for (const f of await walk(d)) total += (await fs.promises.stat(f).catch(() => ({ size: 0 }))).size;
  return total;
}
systemRouter.get('/system', ah(async (req, res) => {
  mainOnly(req);
  let disk = null;
  try { const s = await fs.promises.statfs(MEDIA_DIR); disk = { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { /* ignore */ }
  res.json({
    version: VERSION, hw: await detectHw(), disk, cacheBytes: await dirSize(CACHE_DIR),
    paths: { config: CONFIG_DIR, media: MEDIA_DIR, downloads: DOWNLOADS_DIR, import: IMPORT_DIR },
    downloadsMounted: fs.existsSync(DOWNLOADS_DIR), importMounted: fs.existsSync(IMPORT_DIR),
  });
}));
systemRouter.post('/system/hw-test', ah(async (req, res) => { mainOnly(req); res.json(await detectHw(true)); }));
systemRouter.post('/system/clear-cache', ah(async (req, res) => { mainOnly(req); await cleanupHlsDir(); res.json({ ok: true }); }));
systemRouter.post('/system/convert-all', ah(async (req, res) => {
  const rows = db.prepare("SELECT id FROM media WHERE vault = ? AND kind = 'video' AND playable != 1 AND has_copy = 0 AND deleted_at IS NULL").all(req.vault);
  rows.forEach((r) => queueConvert(r.id));
  res.json({ ok: true, count: rows.length });
}));

// ---------- quarantine ----------
systemRouter.get('/quarantine', (req, res) => res.json({ days: QUARANTINE_DAYS, items: listQuarantine(req.vault) }));
systemRouter.delete('/quarantine/:id', ah(async (req, res) => res.json({ deleted: await deleteQuarantined(req.vault, req.params.id) })));
systemRouter.delete('/quarantine', ah(async (req, res) => res.json({ deleted: await deleteQuarantined(req.vault) })));

