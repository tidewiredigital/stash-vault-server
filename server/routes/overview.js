// Overview dashboard for the web companion: one read-only call with what the server is doing for your iPhone
// (backups, storage, library counts, signed-in devices, recent activity, server health).
// Main-vault-only facts (disk, devices, health, import folder) are never shown to a decoy session.
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db, getSetting, now } from '../db.js';
import { ah, sha256 } from '../util.js';
import { VERSION, MEDIA_DIR, IMPORT_DIR } from '../config.js';
import { listActivity } from '../activity.js';
import { encryptionConfigured, keyLoaded } from '../storage.js';
import { certFingerprint } from '../tls.js';
import { detectHw } from '../transcode.js';
import { listJobs } from '../extract.js';
import { isMediaName, isArchiveName } from '../importer.js';

export const overviewRouter = express.Router();

const DAY = 86_400_000;

/** count files waiting in the import folder, giving up past a limit so a huge folder can't stall the page */
async function importWaiting(limit = 5000) {
  let count = 0; let bytes = 0; let more = false;
  const walk = async (dir) => {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (count >= limit) { more = true; return; }
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && (isMediaName(p) || isArchiveName(p))) { count++; bytes += (await fs.promises.stat(p).catch(() => ({ size: 0 }))).size; }
    }
  };
  await walk(IMPORT_DIR);
  return { exists: fs.existsSync(IMPORT_DIR), count, bytes, more };
}

const BATCH_SOURCES = new Set(['app', 'upload', 'import', 'browser']);

overviewRouter.get('/overview', ah(async (req, res) => {
  const v = req.vault;
  const main = v === 'main';
  const live = 'FROM media WHERE vault = ? AND deleted_at IS NULL AND live_hidden = 0';

  const lib = db.prepare(`SELECT COUNT(*) total, SUM(size) bytes, SUM(kind = 'video') videos, SUM(kind IN ('image','live')) photos, SUM(kind = 'gif') gifs,
    SUM(favorite = 1) favorites, SUM(has_copy) copies ${live}`).get(v);
  const trash = db.prepare('SELECT COUNT(*) c, SUM(size) b FROM media WHERE vault = ? AND deleted_at IS NOT NULL').get(v);
  const albums = db.prepare('SELECT SUM(is_folder = 0) albums, SUM(is_folder = 1) folders FROM albums WHERE vault = ?').get(v);
  const people = db.prepare('SELECT COUNT(*) c FROM performers WHERE vault = ?').get(v).c;
  const tags = db.prepare('SELECT COUNT(*) c FROM tags WHERE vault = ?').get(v).c;
  const toConvert = db.prepare(`SELECT COUNT(*) c ${live} AND kind = 'video' AND playable != 1 AND has_copy = 0`).get(v).c;

  // backups from the iPhone app (source 'app'); end-to-end items are stored as ciphertext (encrypted = 2)
  const app = db.prepare(`SELECT COUNT(*) items, SUM(size) bytes, MAX(added_at) last, SUM(encrypted = 2) e2e, SUM(added_at > ?) day ${live} AND (source = 'app' OR encrypted = 2)`).get(now() - DAY, v);
  const sealed = db.prepare(`SELECT COUNT(*) c ${live} AND encrypted = 2`).get(v).c;
  const key = getSetting(`e2e.key.${v}`);

  // recent additions grouped per source and hour (survives restarts, unlike the in-memory activity list)
  // anything encrypted on the iPhone came from the app (it keeps the item's own source, e.g. "upload"), except
  // pages saved from the web, which stay "saved from web pages"
  const batches = db.prepare(`SELECT CASE WHEN encrypted = 2 AND IFNULL(source, 'upload') != 'browser' THEN 'app' ELSE source END src, CAST(added_at / 3600000 AS INTEGER) h, COUNT(*) n, MAX(added_at) t, SUM(size) bytes
    FROM media WHERE vault = ? AND live_hidden = 0 AND added_at > ? GROUP BY src, h ORDER BY t DESC LIMIT 20`).all(v, now() - 30 * DAY)
    .filter((b) => BATCH_SOURCES.has(b.src || 'upload'))
    .map((b) => ({ source: b.src || 'upload', count: b.n, bytes: b.bytes || 0, at: b.t }));
  const tasks = listActivity(v).slice(0, 12).map((a) => ({ id: a.id, type: a.type, title: a.title, status: a.status, progress: a.progress, detail: a.detail, at: a.updated || a.created }));
  const jobs = listJobs(v, 8).map((j) => ({ id: j.id, title: j.title, url: j.url, status: j.status, imported: j.imported, failed: j.failed, at: j.updatedAt || j.createdAt }));
  const running = db.prepare("SELECT COUNT(*) c FROM extract_jobs WHERE vault = ? AND status IN ('queued','running')").get(v).c;

  const out = {
    version: VERSION,
    main,
    library: {
      total: lib.total || 0, photos: lib.photos || 0, videos: lib.videos || 0, gifs: lib.gifs || 0, favorites: lib.favorites || 0,
      bytes: lib.bytes || 0, copies: lib.copies || 0, albums: albums.albums || 0, folders: albums.folders || 0, people, tags,
      trash: trash.c || 0, trashBytes: trash.b || 0, toConvert,
    },
    backups: {
      items: app.items || 0, bytes: app.bytes || 0, last: app.last || null, lastDay: app.day || 0,
      endToEnd: sealed, endToEndFromApp: app.e2e || 0, keySet: !!key, keySetAt: key?.at || null,
    },
    activity: { batches, tasks, jobs, runningJobs: running },
  };

  if (main) {
    let disk = null;
    try { const s = await fs.promises.statfs(MEDIA_DIR); disk = { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { /* not supported here */ }
    const enc = db.prepare(`SELECT SUM(encrypted = 1) server, SUM(encrypted = 0) plain ${live}`).get(v);
    const hw = await detectHw();
    const sessions = db.prepare('SELECT id, ua, ip, last_seen, vault FROM sessions WHERE vault = ? ORDER BY last_seen DESC LIMIT 20').all('main');
    out.storage = { disk, mediaDir: MEDIA_DIR };
    out.devices = sessions.map((s) => ({ ref: sha256(`ref:${s.id}`).slice(0, 16), ua: s.ua || '', ip: s.ip || '', lastSeen: s.last_seen, current: s.id === req.session?.id }));
    out.health = {
      uptime: Math.round(process.uptime()),
      https: !!certFingerprint(), thisRequestSecure: !!req.socket.encrypted, requireHttps: !!getSetting('security.requireHttps'),
      encryptionAtRest: { enabled: !!getSetting('library.encrypt'), configured: encryptionConfigured(), keyLoaded: keyLoaded(), serverEncrypted: enc.server || 0, plain: enc.plain || 0 },
      hardwareVideo: !!hw?.vaapi,
    };
    out.importFolder = await importWaiting();
  }
  res.json(out);
}));
