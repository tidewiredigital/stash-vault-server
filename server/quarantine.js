// Quarantine for executables / scripts found in downloads, archives and uploads.
// Files are stored outside the media library, XOR-scrambled with a per-file random key (so they can't be run,
// opened or picked up by anything scanning the share), read-only, with no extension. Auto-deleted after 7 days.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CONFIG_DIR } from './config.js';
import { db, now } from './db.js';
import { randomId, extOf } from './util.js';

export const QUARANTINE_DAYS = 7;
const QDIR = path.join(CONFIG_DIR, 'quarantine');
fs.mkdirSync(QDIR, { recursive: true, mode: 0o700 });
try { fs.chmodSync(QDIR, 0o700); } catch { /* ignore */ }

db.exec(`CREATE TABLE IF NOT EXISTS quarantine (
  id TEXT PRIMARY KEY, vault TEXT, filename TEXT, reason TEXT, source TEXT, size INTEGER, sha256 TEXT, xkey BLOB, created INTEGER
)`);

const EXE_EXT = new Set([
  'exe', 'msi', 'msp', 'com', 'scr', 'pif', 'cpl', 'dll', 'sys', 'drv', 'ocx', 'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'vbs', 'vbe', 'js', 'jse',
  'wsf', 'wsh', 'hta', 'lnk', 'reg', 'inf', 'jar', 'apk', 'xapk', 'dmg', 'pkg', 'app', 'deb', 'rpm', 'sh', 'bash', 'run', 'bin', 'elf', 'out',
  'command', 'scpt', 'msc', 'gadget', 'appx', 'msix', 'appxbundle', 'iso', 'img', 'vhd', 'vhdx', 'docm', 'xlsm', 'pptm', 'url', 'desktop', 'py', 'pl',
]);

/** Name-only check (cheap). Catches double extensions like "video.mp4.exe". */
export function dangerousName(name) {
  const ext = extOf(name);
  if (EXE_EXT.has(ext)) return `Executable or script (.${ext})`;
  return null;
}

/** Full check: extension + file signature (catches executables disguised as photos/videos). */
export async function dangerReason(file, name = path.basename(file)) {
  const byName = dangerousName(name);
  if (byName) return byName;
  let head;
  try {
    const fh = await fs.promises.open(file, 'r');
    try { head = Buffer.alloc(4096); const r = await fh.read(head, 0, 4096, 0); head = head.subarray(0, r.bytesRead); } finally { await fh.close(); }
  } catch { return null; }
  const hex = head.toString('hex');
  if (hex.startsWith('4d5a')) return 'Windows program disguised as another file type';
  if (hex.startsWith('7f454c46')) return 'Linux program disguised as another file type';
  if (/^(feedface|feedfacf|cefaedfe|cffaedfe|cafebabe)/.test(hex)) return 'macOS program disguised as another file type';
  if (head.toString('latin1', 0, 2) === '#!') return 'Script disguised as another file type';
  // a playlist posing as a video: ffmpeg would follow the files it lists (including ones on the server itself)
  // (also behind a tag header or a byte-order mark, which ffmpeg skips when it looks at a file)
  const text = head.toString('latin1');
  if (text.includes('#EXTM3U') || /^\s*(\ufeff|ï»¿)?\s*ffconcat/i.test(text.replace(/^ID3[\s\S]{7}/, ''))) return 'Playlist disguised as a video';
  return null;
}

function xorStream(key) {
  let pos = 0;
  return new Transform({
    transform(chunk, enc, cb) {
      const out = Buffer.allocUnsafe(chunk.length);
      for (let i = 0; i < chunk.length; i++) out[i] = chunk[i] ^ key[(pos + i) % key.length];
      pos += chunk.length;
      cb(null, out);
    },
  });
}

/** Move (or copy) a file into quarantine. Never throws for the caller's sake — returns the row or null. */
export async function quarantine(file, { vault = 'main', name, reason, source = '', mode = 'move' } = {}) {
  try {
    const id = randomId(10);
    const key = crypto.randomBytes(32);
    const dst = path.join(QDIR, `${id}.q`);
    const hash = crypto.createHash('sha256');
    let size = 0;
    await pipeline(
      fs.createReadStream(file),
      new Transform({ transform(c, e, cb) { hash.update(c); size += c.length; cb(null, c); } }),
      xorStream(key),
      fs.createWriteStream(dst, { mode: 0o400 }),
    );
    await fs.promises.chmod(dst, 0o400).catch(() => {});
    if (mode === 'move') await fs.promises.unlink(file).catch(() => {});
    const row = { id, vault, filename: String(name || path.basename(file)).slice(0, 300), reason, source: String(source).slice(0, 300), size, sha256: hash.digest('hex'), xkey: key, created: now() };
    db.prepare('INSERT INTO quarantine (id, vault, filename, reason, source, size, sha256, xkey, created) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(row.id, row.vault, row.filename, row.reason, row.source, row.size, row.sha256, row.xkey, row.created);
    console.warn(`[quarantine] ${row.filename} — ${reason} (from ${source || 'unknown'})`);
    return row;
  } catch (e) {
    console.error('[quarantine] failed, deleting file instead:', e.message);
    if (mode === 'move') await fs.promises.unlink(file).catch(() => {});
    return null;
  }
}

export function listQuarantine(vault) {
  return db.prepare('SELECT id, filename, reason, source, size, sha256, created FROM quarantine WHERE vault = ? ORDER BY created DESC').all(vault)
    .map((r) => ({ ...r, expires: r.created + QUARANTINE_DAYS * 86400_000 }));
}
export async function deleteQuarantined(vault, id) {
  const rows = id ? db.prepare('SELECT id FROM quarantine WHERE vault = ? AND id = ?').all(vault, id) : db.prepare('SELECT id FROM quarantine WHERE vault = ?').all(vault);
  for (const r of rows) {
    const f = path.join(QDIR, `${r.id}.q`);
    await fs.promises.chmod(f, 0o600).catch(() => {});
    await fs.promises.unlink(f).catch(() => {});
    db.prepare('DELETE FROM quarantine WHERE id = ?').run(r.id);
  }
  return rows.length;
}
export async function purgeQuarantine() {
  const old = db.prepare('SELECT id, vault FROM quarantine WHERE created < ?').all(now() - QUARANTINE_DAYS * 86400_000);
  for (const r of old) await deleteQuarantined(r.vault, r.id);
  // orphaned files
  for (const f of await fs.promises.readdir(QDIR).catch(() => [])) {
    const id = f.replace(/\.q$/, '');
    if (!db.prepare('SELECT 1 FROM quarantine WHERE id = ?').get(id)) { await fs.promises.chmod(path.join(QDIR, f), 0o600).catch(() => {}); await fs.promises.unlink(path.join(QDIR, f)).catch(() => {}); }
  }
  return old.length;
}
