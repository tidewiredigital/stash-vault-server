// File layout + optional chunked AES-256-GCM encryption at rest.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DIRS, LIBRARY_DIR, LIBRARY_EXPLICIT, MEDIA_DIR } from './config.js';
import { db, getSetting, setSetting } from './db.js';
import { HttpError } from './util.js';

const MAGIC = Buffer.from('STASHENC1');
const CHUNK = 1024 * 1024; // plaintext bytes per chunk
const TAG = 16;
const HEADER = MAGIC.length + 4 + 8 + 8; // magic, chunk size, plain size, nonce prefix

let masterKey = null; // Buffer(32) when unlocked

export const sub = (uid) => uid.slice(0, 2);
// originals and playable copies live in App Data or the Library folder (per item); thumbnails always stay in App Data (fast browsing)
export const LIB_DIRS = { originals: path.join(LIBRARY_DIR, 'originals'), playable: path.join(LIBRARY_DIR, 'playable') };
const dirsFor = (m) => (m.location === 'library' ? LIB_DIRS : DIRS);
export const originalPath = (m) => path.join(dirsFor(m).originals, sub(m.uid), `${m.uid}.${m.encrypted ? 'enc' : m.ext}`);
export const thumbPath = (m) => path.join(DIRS.thumbs, sub(m.uid), `${m.uid}.${m.encrypted ? 'enc' : 'jpg'}`);
export const copyPath = (m, ext) => path.join(dirsFor(m).playable, sub(m.uid), `${m.uid}.${ext}${m.encrypted ? '.enc' : ''}`);

// ---------- one job at a time per item ----------
// Moving, encrypting, resealing, converting and deleting an item all rewrite its files. Each runs inside withItem(id),
// re-reads the item there, and so never works from a stale copy (a move and an encryption job at the same time used to
// leave items pointing at files that weren't there).
const itemLocks = new Map();
export async function withItem(id, fn) {
  const prev = itemLocks.get(id) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const tail = prev.then(() => mine);
  itemLocks.set(id, tail);
  await prev;
  try { return await fn(); } finally {
    release();
    if (itemLocks.get(id) === tail) itemLocks.delete(id);
  }
}

// ---------- Library folder ----------
/** a real folder mapped into the container at /library (not just the empty directory inside the image) */
export function libraryStatus() {
  let mounted = false;
  try {
    const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((l) => l.split(' ')[4]);
    mounted = mounts.includes(LIBRARY_DIR);
  } catch { mounted = LIBRARY_EXPLICIT && fs.existsSync(LIBRARY_DIR); }   // not Linux (development): STASH_LIBRARY set by hand
  let writable = false;
  if (mounted) { try { fs.accessSync(LIBRARY_DIR, fs.constants.W_OK); writable = true; } catch { /* read-only */ } }
  let free = null;
  if (mounted) { try { const s = fs.statfsSync(LIBRARY_DIR); free = s.bavail * s.bsize; } catch { /* unknown */ } }
  return { mounted, writable, ready: mounted && writable, path: LIBRARY_DIR, free };
}
/** where a new item goes: the Library folder when it's chosen and ready, otherwise App Data */
/** the chosen place for new items. Never chosen yet: a new server with a Library folder stores there from the start;
 *  one that already has media in App Data keeps adding there until you move it (Settings → Storage), so a library is
 *  never split without asking. */
export function newItemsChoice() {
  const v = getSetting('storage.newItems');
  if (v === 'library' || v === 'appdata') return v;
  const inApp = db.prepare("SELECT COUNT(*) n FROM media WHERE IFNULL(location, 'appdata') = 'appdata'").get().n;
  return libraryStatus().ready && !inApp ? 'library' : 'appdata';
}
export function newItemLocation() {
  const v = newItemsChoice();
  if (getSetting('storage.newItems') == null) setSetting('storage.newItems', v);
  return v === 'library' && libraryStatus().ready ? 'library' : 'appdata';
}
/** where a folder really is: the mount it sits on inside the container (from /proc/self/mountinfo). The host path
 *  itself can't be seen from inside a container; for an Unraid user share (fuse.shfs) the share and sub-folder can. */
export function mountOf(p) {
  let best = null;
  try {
    for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
      const [a, b] = line.split(' - ');
      if (!b) continue;
      const f = a.split(' '); const g = b.split(' ');
      const un = (x) => x.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
      const point = un(f[4]);
      if (p !== point && !p.startsWith(point.endsWith('/') ? point : `${point}/`)) continue;
      if (!best || point.length > best.point.length) best = { point, root: un(f[3]), fstype: g[0], source: un(g[1] || '') };
    }
  } catch { return null; }   // not Linux (development)
  if (!best) return null;
  // the container's own layer: the folder isn't mapped to anything on the host
  const inContainer = best.fstype === 'overlay' || best.point === '/';
  let host = null;
  if (!inContainer && best.root && best.root !== '/') {
    const rel = path.posix.join(best.root, path.posix.relative(best.point, p));
    host = best.fstype === 'fuse.shfs' ? { share: rel.replace(/^\/+/, '') } : { folder: rel, drive: best.source };
  }
  return { mapped: !inContainer, host };
}
export function diskOf(dir) {
  try { const s = fs.statfsSync(dir); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { return null; }
}

/** the files an item has in its current place (original + playable copies) and their total size */
export async function itemFiles(m) {
  const out = []; let bytes = 0;
  for (const f of [originalPath(m), copyPath(m, 'mp4'), copyPath(m, 'jpg')]) {
    const st = await fs.promises.stat(f).catch(() => null);
    if (st) { out.push(f); bytes += st.size; }
  }
  return { files: out, bytes };
}

async function hashFile(f) {
  const h = crypto.createHash('sha256');
  for await (const b of fs.createReadStream(f)) h.update(b);
  return h.digest('hex');
}
/** copy src to dst (via dst.moving), hashing the source as it's read, then re-read the copy and compare */
async function copyVerified(src, dst) {
  const tmp = `${dst}.moving`;
  const h = crypto.createHash('sha256');
  let size = 0;
  const rd = fs.createReadStream(src);
  rd.on('data', (b) => { h.update(b); size += b.length; });
  const { pipeline } = await import('node:stream/promises');
  try { await pipeline(rd, fs.createWriteStream(tmp)); }
  catch (e) { await fs.promises.unlink(tmp).catch(() => {}); throw e; }   // e.g. the drive filled up: no half copy left behind
  const want = h.digest('hex');
  const got = await fs.promises.stat(tmp);
  if (got.size !== size) { await fs.promises.unlink(tmp).catch(() => {}); throw new Error('copy incomplete'); }
  if ((await hashFile(tmp)) !== want) { await fs.promises.unlink(tmp).catch(() => {}); throw new Error("the copy didn't match the original"); }
  await fs.promises.rename(tmp, dst);
  return size;
}

/** moves one item's files (original + playable copies) to App Data or the Library folder; each file is copied, checked
 *  (size and SHA-256) and only then put in place; the old files go only in commit(), after the database points at the new ones */
export async function moveMediaFiles(m, to) {
  if (to !== 'library' && to !== 'appdata') throw new HttpError(400, 'Unknown location');
  if ((m.location || 'appdata') === to) return false;
  if (to === 'library' && !libraryStatus().ready) throw new HttpError(409, 'The Library folder isn\'t set up. Map a folder to /library in the container settings first.', 'library_missing');
  const n = { ...m, location: to };
  const pairs = [[originalPath(m), originalPath(n)], [copyPath(m, 'mp4'), copyPath(n, 'mp4')], [copyPath(m, 'jpg'), copyPath(n, 'jpg')]];
  const done = [];
  let bytes = 0;
  // the original must be there: moving an item whose file is missing would only repoint it at an empty folder
  if (!(await fs.promises.stat(pairs[0][0]).catch(() => null))) throw new HttpError(409, "This item's file is missing, so it can't be moved.", 'file_missing');
  try {
    for (const [src, dst] of pairs) {
      const st = await fs.promises.stat(src).catch(() => null);
      if (!st) continue;
      // the Library folder mapped onto App Data itself: source and destination are the same file, nothing to move
      // (copying over it and then deleting the "old" one would delete the only copy)
      const there = await fs.promises.stat(dst).catch(() => null);
      if (there && there.ino === st.ino && there.dev === st.dev) continue;
      await fs.promises.mkdir(path.dirname(dst), { recursive: true });
      bytes += await copyVerified(src, dst);
      done.push([src, dst]);
    }
  } catch (e) {
    for (const [, dst] of done) await fs.promises.unlink(dst).catch(() => {});
    throw new HttpError(500, `Couldn't move the files: ${e.message}`);
  }
  return { done, bytes, commit: async () => { for (const [src] of done) await fs.promises.unlink(src).catch(() => {}); } };
}

/** after a restart in the middle of a move: the database already points at the new place but the old copy may still be
 *  there. It's removed only when the new copy exists with the same size (and isn't the very same file). */
export async function removeLeftovers(m) {
  const cur = m.location === 'library' ? 'library' : 'appdata';
  const other = { ...m, location: cur === 'library' ? 'appdata' : 'library' };
  if (cur === 'library' && !libraryStatus().ready) return 0;
  let n = 0;
  for (const ext of [null, 'mp4', 'jpg']) {
    const old = ext ? copyPath(other, ext) : originalPath(other);
    const now = ext ? copyPath(m, ext) : originalPath(m);
    const a = await fs.promises.stat(old).catch(() => null);
    if (!a) continue;
    const b = await fs.promises.stat(now).catch(() => null);
    if (!b || b.size !== a.size || (a.ino === b.ino && a.dev === b.dev)) continue;
    await fs.promises.unlink(old).catch(() => {}); n++;
  }
  return n;
}

/** the App Data media folder and the Library folder: mapped or not, where on the host (when that can be known), space */
export function locationsInfo() {
  const lib = libraryStatus();
  return {
    appdata: { path: MEDIA_DIR, ready: true, mount: mountOf(MEDIA_DIR), disk: diskOf(MEDIA_DIR) },
    library: { path: LIBRARY_DIR, ready: lib.ready, mounted: lib.mounted, writable: lib.writable, mount: lib.mounted ? mountOf(LIBRARY_DIR) : null, disk: lib.mounted ? diskOf(LIBRARY_DIR) : null },
  };
}

// ---------- key management ----------
function deriveKek(password, salt) {
  return crypto.scryptSync(password, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}
function wrap(key, kek) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', kek, iv);
  const ct = Buffer.concat([c.update(key), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function unwrap(blob, kek) {
  const b = Buffer.from(blob, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', kek, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}

export const encryptionConfigured = () => !!getSetting('enc.wrapped');
export const keyLoaded = () => !!masterKey;

/** Called on password login: unwraps the vault key if encryption is configured. */
export function loadKeyWithPassword(password) {
  const wrapped = getSetting('enc.wrapped');
  if (!wrapped) return false;
  try { masterKey = unwrap(wrapped, deriveKek(password, Buffer.from(getSetting('enc.salt'), 'base64'))); return true; }
  catch { return false; }
}
export function createKey(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.randomBytes(32);
  setSetting('enc.salt', salt.toString('base64'));
  setSetting('enc.wrapped', wrap(key, deriveKek(password, salt)));
  masterKey = key;
}
export function rewrapKey(newPassword) {
  if (!masterKey) return;
  const salt = crypto.randomBytes(16);
  setSetting('enc.salt', salt.toString('base64'));
  setSetting('enc.wrapped', wrap(masterKey, deriveKek(newPassword, salt)));
}
export function requireKey() {
  if (!masterKey) throw new HttpError(423, 'Encrypted vault is locked. Sign in with your password to unlock it.', 'vault_key_required');
  return masterKey;
}

// ---------- encrypt / decrypt ----------
function nonce(prefix, i) {
  const n = Buffer.alloc(12); prefix.copy(n, 0); n.writeUInt32BE(i, 8); return n;
}

export async function encryptFile(src, dst) {
  const key = requireKey();
  const stat = await fs.promises.stat(src);
  const prefix = crypto.randomBytes(8);
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  const tmp = dst + '.part';
  const fin = await fs.promises.open(src, 'r');
  const fout = await fs.promises.open(tmp, 'w');
  try {
    const hdr = Buffer.alloc(HEADER);
    MAGIC.copy(hdr, 0); hdr.writeUInt32BE(CHUNK, 9); hdr.writeBigUInt64BE(BigInt(stat.size), 13); prefix.copy(hdr, 21);
    await fout.write(hdr);
    const buf = Buffer.alloc(CHUNK);
    let i = 0; let pos = 0;
    while (pos < stat.size) {
      const { bytesRead } = await fin.read(buf, 0, CHUNK, pos);
      if (!bytesRead) break;
      const c = crypto.createCipheriv('aes-256-gcm', key, nonce(prefix, i));
      const ct = Buffer.concat([c.update(buf.subarray(0, bytesRead)), c.final(), c.getAuthTag()]);
      await fout.write(ct);
      pos += bytesRead; i++;
    }
  } finally { await fin.close(); await fout.close(); }
  await fs.promises.rename(tmp, dst);
}

async function readHeader(fh) {
  const hdr = Buffer.alloc(HEADER);
  await fh.read(hdr, 0, HEADER, 0);
  if (!hdr.subarray(0, 9).equals(MAGIC)) throw new Error('Not a Stash encrypted file');
  return { chunk: hdr.readUInt32BE(9), size: Number(hdr.readBigUInt64BE(13)), prefix: hdr.subarray(21, 29) };
}

export async function encryptedSize(file) {
  const fh = await fs.promises.open(file, 'r');
  try { return (await readHeader(fh)).size; } finally { await fh.close(); }
}

/** async generator of plaintext buffers for byte range [start, end] inclusive */
export async function* decryptRange(file, start = 0, end = Infinity) {
  const key = requireKey();
  const fh = await fs.promises.open(file, 'r');
  try {
    const { chunk, size, prefix } = await readHeader(fh);
    end = Math.min(end, size - 1);
    if (start > end) return;
    let ci = Math.floor(start / chunk);
    const last = Math.floor(end / chunk);
    const ebuf = Buffer.alloc(chunk + TAG);
    for (; ci <= last; ci++) {
      const plainLen = Math.min(chunk, size - ci * chunk);
      const off = HEADER + ci * (chunk + TAG);
      const { bytesRead } = await fh.read(ebuf, 0, plainLen + TAG, off);
      const d = crypto.createDecipheriv('aes-256-gcm', key, nonce(prefix, ci));
      d.setAuthTag(ebuf.subarray(plainLen, plainLen + TAG));
      let plain = Buffer.concat([d.update(ebuf.subarray(0, Math.min(plainLen, bytesRead))), d.final()]);
      const cStart = ci * chunk;
      const s = Math.max(0, start - cStart);
      const e = Math.min(plain.length, end - cStart + 1);
      yield plain.subarray(s, e);
    }
  } finally { await fh.close(); }
}

export async function decryptToFile(src, dst) {
  // written next to the destination first and renamed when complete: a failure never leaves half a file under the real name
  const tmp = dst + '.part';
  const out = fs.createWriteStream(tmp);
  let failed = null;
  out.on('error', (e) => { failed = e; }); // e.g. a full disk: fail this file instead of crashing the server
  try {
    for await (const b of decryptRange(src)) {
      if (failed) break;
      if (!out.write(b)) await drained(out);
    }
  } catch (e) { failed = failed || e; }
  if (failed) { out.destroy(); await fs.promises.unlink(tmp).catch(() => {}); throw failed; }
  await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
  await fs.promises.rename(tmp, dst);
}

/** wait for 'drain', but also give up when the stream closes or fails (a client that went away never drains) */
function drained(stream) {
  return new Promise((resolve) => {
    const done = () => { stream.off('drain', done); stream.off('close', done); stream.off('error', done); resolve(); };
    stream.on('drain', done); stream.on('close', done); stream.on('error', done);
  });
}

export async function readWhole(file, encrypted) {
  if (!encrypted) return fs.promises.readFile(file);
  const parts = []; for await (const b of decryptRange(file)) parts.push(b); return Buffer.concat(parts);
}

/** Store a plaintext buffer (thumbs) at path, encrypting if needed */
export async function writeBuffer(dst, buf, encrypted) {
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  if (!encrypted) return fs.promises.writeFile(dst, buf);
  const tmp = dst + '.plain';
  await fs.promises.writeFile(tmp, buf);
  try { await encryptFile(tmp, dst); } finally { await fs.promises.unlink(tmp).catch(() => {}); }
}

/**
 * Send a file (optionally encrypted) with HTTP Range support.
 */
export async function sendFile(req, res, file, { encrypted, mime, filename, download, cache = 'private, max-age=31536000, immutable' }) {
  let size;
  try { size = encrypted ? await encryptedSize(file) : (await fs.promises.stat(file)).size; }
  catch { res.status(404).end(); return; }
  if (encrypted) requireKey();
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mime || 'application/octet-stream');
  res.setHeader('Cache-Control', cache);
  if (filename) res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(filename)}`);
  let start = 0; let end = size - 1;
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    // "bytes=-" (neither end given) isn't a usable range: send the whole file
    if (m && (m[1] !== '' || m[2] !== '')) {
      if (m[1] === '' && m[2]) { start = Math.max(0, size - parseInt(m[2], 10)); }
      else { start = parseInt(m[1], 10); if (m[2]) end = Math.min(parseInt(m[2], 10), size - 1); }
      if (start >= size || start > end) { res.status(416).setHeader('Content-Range', `bytes */${size}`); res.end(); return; }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
  }
  res.setHeader('Content-Length', end - start + 1);
  if (req.method === 'HEAD') { res.end(); return; }
  if (!encrypted) {
    const s = fs.createReadStream(file, { start, end });
    s.on('error', () => res.destroy());
    s.pipe(res);
    req.on('close', () => s.destroy());
    return;
  }
  let closed = false; req.on('close', () => { closed = true; }); res.on('close', () => { closed = true; });
  try {
    for await (const b of decryptRange(file, start, end)) {
      if (closed || res.destroyed) break;
      if (!res.write(b)) await drained(res);
    }
    if (!closed && !res.destroyed) res.end();
  } catch (e) { res.destroy(e); }
}
