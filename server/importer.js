import fs from 'node:fs';
import path from 'node:path';
import { fileTypeFromFile } from 'file-type';
import { DIRS } from './config.js';
import { db, getSetting, now } from './db.js';
import { extOf, mediaKindForExt, hashFile, randomId, moveFile, Queue, IMAGE_EXT, VIDEO_EXT, run, ARCHIVE_EXT, walk, rmrf } from './util.js';
import {
  ffprobe, exifRead, stripGps, takenFromMeta, videoPlayability, videoInfo, imageSource, makeThumb, videoFrame, dhash,
  needsDisplayCopy, displayJpeg, mimeFor,
} from './mediatools.js';
import { originalPath, thumbPath, copyPath, encryptFile, writeBuffer, keyLoaded, newItemLocation } from './storage.js';
import { queueConvert } from './transcode.js';
import { dangerReason, quarantine } from './quarantine.js';
import { emit } from './events.js';

const importQueue = new Queue(2);
const RAW_LIKE = new Set(['dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'rw2', 'raf']);

const FT_EXT = { jpg: 'jpg', png: 'png', gif: 'gif', webp: 'webp', heic: 'heic', avif: 'avif', bmp: 'bmp', tif: 'tif', mp4: 'mp4', mov: 'mov', mkv: 'mkv', webm: 'webm', avi: 'avi', wmv: 'wmv', asf: 'wmv', flv: 'flv', mpg: 'mpg', mts: 'mts', m4v: 'm4v', '3gp': '3gp', ogv: 'ogv', jxl: 'jxl', psd: 'psd', dng: 'dng', cr2: 'cr2', nef: 'nef', arw: 'arw', orf: 'orf', rw2: 'rw2', raf: 'raf', cr3: 'cr3' };

export async function detectKind(file, name) {
  let ext = extOf(name || file);
  try {
    const ft = await fileTypeFromFile(file);
    const keepExt = RAW_LIKE.has(ext) || ['heif', 'ts', 'm2ts', 'mts', 'jpeg', 'jfif'].includes(ext);
    // trust magic bytes (e.g. ".jpg" files that are really WebP) unless the extension is a more specific variant
    if (ft && FT_EXT[ft.ext] && !keepExt) ext = FT_EXT[ft.ext];
  } catch { /* fall back to extension */ }
  if (ext === 'jpeg' || ext === 'jfif') ext = 'jpg';
  return { ext, kind: mediaKindForExt(ext) };
}

export function isMediaName(name) { const e = extOf(name); return IMAGE_EXT.has(e) || VIDEO_EXT.has(e); }
export function isArchiveName(name) { const e = extOf(name); return ARCHIVE_EXT.has(e) || /\.r\d\d$/i.test(name) || /\.part0*1\.rar$/i.test(name); }

// ---------- destinations ----------
/** keep only ids that belong to this vault (a decoy session must never touch the main vault's albums or performers) */
function ownIds(table, vault, ids) {
  const list = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 2000);
  if (!list.length) return [];
  return db.prepare(`SELECT id FROM ${table} WHERE vault = ? AND id IN (${list.map(() => '?').join(',')})`).all(vault, ...list).map((r) => r.id);
}
export function resolveDest(vault, dest = {}) {
  const albumIds = new Set(ownIds('albums', vault, dest.albumIds));
  if (dest.newAlbumParentId && !ownIds('albums', vault, [dest.newAlbumParentId]).length) dest = { ...dest, newAlbumParentId: null };
  if (dest.newAlbumName && String(dest.newAlbumName).trim()) {
    const name = String(dest.newAlbumName).trim().slice(0, 120);
    const existing = db.prepare('SELECT id FROM albums WHERE vault = ? AND name = ? AND is_folder = 0 AND IFNULL(parent_id,0) = ?').get(vault, name, Number(dest.newAlbumParentId) || 0);
    albumIds.add(existing ? existing.id : Number(db.prepare('INSERT INTO albums (vault, parent_id, name, is_folder, created_at) VALUES (?,?,?,0,?)')
      .run(vault, Number(dest.newAlbumParentId) || null, name, now()).lastInsertRowid));
  }
  const performerIds = new Set(ownIds('performers', vault, dest.performerIds));
  for (const n of dest.newPerformers || []) {
    const name = String(n).trim().slice(0, 120); if (!name) continue;
    const ex = db.prepare('SELECT id FROM performers WHERE vault = ? AND name = ? COLLATE NOCASE').get(vault, name);
    performerIds.add(ex ? ex.id : Number(db.prepare('INSERT INTO performers (vault, name, created_at) VALUES (?,?,?)').run(vault, name, now()).lastInsertRowid));
  }
  return { albumIds: [...albumIds], performerIds: [...performerIds], tags: (dest.tags || []).map((t) => String(t).trim()).filter(Boolean) };
}

export function linkMedia(vault, mediaId, { albumIds = [], performerIds = [], tags = [] }) {
  const t = now();
  for (const a of albumIds) db.prepare('INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?,?,?)').run(a, mediaId, t);
  for (const p of performerIds) db.prepare('INSERT OR IGNORE INTO media_performers (media_id, performer_id) VALUES (?,?)').run(mediaId, p);
  for (const name of tags) {
    db.prepare('INSERT OR IGNORE INTO tags (vault, name) VALUES (?,?)').run(vault, name);
    const tag = db.prepare('SELECT id FROM tags WHERE vault = ? AND name = ?').get(vault, name);
    db.prepare('INSERT OR IGNORE INTO media_tags (media_id, tag_id) VALUES (?,?)').run(mediaId, tag.id);
  }
}

// ---------- import ----------
/**
 * Import one file into the vault.
 * opts: { vault, name, mode: 'move'|'copy', dest (resolved), source, sourceUrl, sourceName, mtime }
 */
export function importFile(src, opts) { return importQueue.push(() => doImport(src, opts)); }

async function doImport(src, opts) {
  const vault = opts.vault || 'main';
  const name = opts.name || path.basename(src);
  const { ext, kind } = await detectKind(src, name);
  if (!kind) throw new Error(`Unsupported file type: ${name}`);
  const encrypt = !!getSetting('library.encrypt');
  if (encrypt && !keyLoaded()) throw new Error('The encrypted vault is locked. Sign in with your password first.');

  const sha = await hashFile(src);
  const dup = db.prepare('SELECT * FROM media WHERE vault = ? AND sha256 = ? AND deleted_at IS NULL').get(vault, sha);
  if (dup && getSetting('library.skipDuplicates')) {
    if (opts.dest) linkMedia(vault, dup.id, opts.dest);
    if (opts.mode === 'move') await fs.promises.unlink(src).catch(() => {});
    emit(vault, 'media');
    return { media: dup, duplicate: true };
  }

  const uid = randomId(12).replace(/[-_]/g, 'x');
  const work = path.join(DIRS.work, `${uid}.${ext}`);
  if (opts.mode === 'move') await moveFile(src, work);
  else await fs.promises.copyFile(src, work);

  const m = { uid, ext, kind, vault, encrypted: encrypt ? 1 : 0, location: newItemLocation() };
  try {
    if (getSetting('library.stripGps')) await stripGps(work);
    const meta = await exifRead(work);
    let probe = null;
    let thumbBuf; let displayBuf = null;
    const row = {
      vault, uid, filename: name, ext, kind, mime: mimeFor(ext), size: (await fs.promises.stat(work)).size,
      sha256: sha, added_at: now(), encrypted: m.encrypted, location: m.location, source: opts.source || 'upload', source_url: opts.sourceUrl || null,
      source_name: opts.sourceName || null, content_id: meta.ContentIdentifier || meta.MediaGroupUUID || null,
      width: 0, height: 0, duration: null, vcodec: null, acodec: null, container: null, fps: null, bitrate: null, playable: 1, display_ext: null,
    };

    if (kind === 'video') {
      probe = await ffprobe(work);
      Object.assign(row, videoInfo(probe));
      row.playable = videoPlayability(probe, ext);
      try { thumbBuf = await makeThumb(await videoFrame(work, row.duration)); }
      catch { thumbBuf = await placeholderThumb(); }
    } else {
      const { input, width, height } = await imageSource(work, ext);
      row.width = width; row.height = height;
      thumbBuf = await makeThumb(input);
      if (needsDisplayCopy(ext)) { displayBuf = await displayJpeg(input); row.display_ext = 'jpg'; }
      if (kind === 'gif') {
        try { probe = await ffprobe(work); row.duration = Number(probe.format.duration) || null; } catch { /* ignore */ }
      }
    }
    row.taken_at = takenFromMeta(meta, probe) || opts.mtime || (await fs.promises.stat(src).catch(() => null))?.mtimeMs || row.added_at;
    row.taken_at = Math.round(row.taken_at);
    row.phash = await dhash(thumbBuf).catch(() => null);
    row.meta = JSON.stringify(meta);

    // place files
    await writeBuffer(thumbPath(m), thumbBuf, m.encrypted);
    if (displayBuf) await writeBuffer(copyPath(m, 'jpg'), displayBuf, m.encrypted);
    const dst = originalPath(m);
    if (m.encrypted) { await encryptFile(work, dst); await fs.promises.unlink(work); }
    else await moveFile(work, dst);

    const cols = Object.keys(row);
    const id = Number(db.prepare(`INSERT INTO media (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c])).lastInsertRowid);
    if (opts.dest) linkMedia(vault, id, opts.dest);
    if (getSetting('library.livePairing')) pairLive(id);
    const media = db.prepare('SELECT * FROM media WHERE id = ?').get(id);
    if (kind === 'video' && media.playable !== 1 && !media.live_hidden) {
      if (getSetting('playback.strategy') === 'convert' || media.playable === 2) queueConvert(media.id);
    }
    emit(vault, 'media');
    return { media, duplicate: false };
  } catch (e) {
    // a failed 'move' import puts the file back where it came from: it is the only copy
    if (opts.mode === 'move') await moveFile(work, src).catch(() => {});
    else await fs.promises.unlink(work).catch(() => {});
    throw e;
  }
}

async function placeholderThumb() {
  const sharp = (await import('sharp')).default;
  return sharp({ create: { width: 480, height: 480, channels: 3, background: '#2c2c2e' } }).jpeg().toBuffer();
}

function pairLive(id) {
  const m = db.prepare('SELECT * FROM media WHERE id = ?').get(id);
  let other = null;
  if (m.content_id) {
    other = db.prepare(`SELECT * FROM media WHERE vault = ? AND content_id = ? AND id != ? AND deleted_at IS NULL AND kind != ?`)
      .get(m.vault, m.content_id, id, m.kind);
  }
  if (!other) {
    const stem = path.parse(m.filename).name;
    other = db.prepare(`SELECT * FROM media WHERE vault = ? AND id != ? AND deleted_at IS NULL AND added_at > ? AND kind IN ('image','video') AND kind != ?`)
      .all(m.vault, id, now() - 30 * 60_000, m.kind).find((x) => path.parse(x.filename).name === stem);
  }
  if (!other) return;
  const img = m.kind === 'image' ? m : other.kind === 'image' ? other : null;
  const vid = m.kind === 'video' ? m : other.kind === 'video' ? other : null;
  if (!img || !vid || !(vid.duration > 0 && vid.duration <= 5)) return;
  db.prepare("UPDATE media SET kind = 'live', live_video_id = ? WHERE id = ?").run(vid.id, img.id);
  db.prepare('UPDATE media SET live_hidden = 1 WHERE id = ?').run(vid.id);
  // a hidden live video inherits the image's album/performer/tag links implicitly via the image
}

// ---------- archives ----------
export async function extractArchive(file, outDir) {
  await checkArchiveEntries(file, path.dirname(outDir));
  await fs.promises.mkdir(outDir, { recursive: true });
  await run('unar', ['-q', '-f', '-D', '-o', outDir, file], { timeout: 30 * 60_000 });
  return walk(outDir);
}

/** archives come from the web and download clients: one with links in it (a link to /config, then a file "through" it)
 *  or paths that climb out of the folder is refused before anything is extracted */
// An archive whose list of files can't be read is refused (it used to be extracted unchecked, so a listing too big to
// read skipped the checks). One that unpacks to more than the free space (less a reserve), or to more than 200 GB or
// 100,000 files, is refused too: a small "zip bomb" could otherwise fill the disk the database lives on.
const ARCHIVE_MAX_BYTES = 200 * 1024 ** 3;
const ARCHIVE_MAX_FILES = 100_000;
async function checkArchiveEntries(file, workDir) {
  let list;
  try { list = JSON.parse((await run('lsar', ['-j', file], { timeout: 5 * 60_000, maxBuffer: 256 * 1024 * 1024 })).stdout.toString()); } catch {
    throw new Error("couldn't read the archive's list of files");
  }
  const entries = Array.isArray(list?.lsarContents) ? list.lsarContents : null;
  if (!entries) throw new Error("couldn't read the archive's list of files");
  if (entries.length > ARCHIVE_MAX_FILES) throw new Error('archive has too many files');
  let total = 0;
  for (const e of entries) {
    const name = String(e.XADFileName || '');
    if (e.XADIsLink || e.XADIsHardLink || e.XADLinkDestination !== undefined) throw new Error(`archive contains a link (${name.slice(0, 80)})`);
    if (name.startsWith('/') || name.split(/[\\/]/).includes('..')) throw new Error(`archive path leaves its folder (${name.slice(0, 80)})`);
    total += Math.max(0, Number(e.XADFileSize) || 0);
  }
  let free = Infinity;
  try { const st = await fs.promises.statfs(workDir); free = st.bavail * st.bsize; } catch { /* unknown */ }
  if (total > ARCHIVE_MAX_BYTES || total > free - 5 * 1024 ** 3) throw new Error('archive is too big to unpack here');
}

/**
 * Import a list of files (and archives) with shared options. Returns summary.
 * - Archives (zip/rar/7z/tar/cbz/cbr, multi-part rar) are extracted, including archives nested one level deeper.
 * - Executables/scripts (by extension or by file signature) are quarantined, never imported.
 * onProgress(done, total)
 */
export async function importMany(files, opts, onProgress = () => {}) {
  // failedArchives: top-level archives that didn't extract or whose contents didn't all import (callers must keep those)
  const res = { imported: 0, duplicates: 0, failed: 0, errors: [], mediaIds: [], quarantined: [], failedArchives: [] };
  const expanded = [];
  const cleanup = [];
  const vault = opts.vault || 'main';
  const src = opts.sourceName || opts.sourceUrl || opts.source || '';

  const consider = async (f, depth, fromArchive, rootArchive) => {
    const name = f.name || path.basename(f.path);
    const reason = await dangerReason(f.path, name);
    if (reason) {
      // files inside our own extraction dir can be moved; originals elsewhere (shared folders, import folder copies) are copied
      const q = await quarantine(f.path, { vault, name, reason, source: fromArchive ? `${src} › ${fromArchive}` : src, mode: fromArchive || (f.mode || opts.mode) === 'move' ? 'move' : 'copy' });
      res.quarantined.push({ name, reason, id: q?.id });
      return;
    }
    if (opts.extractArchives !== false && isArchiveName(name)) {
      if (/\.r\d\d$/i.test(name) || /\.part(?!0*1\.)\d+\.rar$/i.test(name) || /\.(z\d\d|7z\.\d{3}(?<!001))$/i.test(name)) return; // continuation volumes
      if (depth > 1) return;
      const dir = path.join(DIRS.work, `x-${randomId(6)}`);
      cleanup.push(dir);
      try {
        const inner = await extractArchive(f.path, dir);
        for (const p of inner.sort()) await consider({ path: p, name: path.basename(p), mode: 'move' }, depth + 1, name, rootArchive || f.path);
      } catch (e) { res.failed++; res.failedArchives.push(rootArchive || f.path); res.errors.push(`${name}: could not extract (${e.message.split('\n')[0].slice(0, 120)})`); }
      return;
    }
    if (isMediaName(name)) expanded.push({ ...f, name, rootArchive });
  };
  for (const f of files) await consider(f, 0, null, null);

  let done = 0;
  await Promise.all(expanded.map(async (f) => {
    try {
      const r = await importFile(f.path, { ...opts, name: f.name || path.basename(f.path), mode: f.mode || opts.mode, mtime: f.mtime });
      if (r.duplicate) res.duplicates++; else res.imported++;
      res.mediaIds.push(r.media.id);
    } catch (e) {
      res.failed++; res.errors.push(`${f.name || path.basename(f.path)}: ${e.message}`);
      if (f.rootArchive) res.failedArchives.push(f.rootArchive);
    }
    onProgress(++done, expanded.length);
  }));
  for (const d of cleanup) await rmrf(d);
  return res;
}
