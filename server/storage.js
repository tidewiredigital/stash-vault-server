// File layout + optional chunked AES-256-GCM encryption at rest.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DIRS, LIBRARY_DIR, LIBRARY_EXPLICIT } from './config.js';
import { getSetting, setSetting } from './db.js';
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
export function newItemLocation() {
  return getSetting('storage.newItems') === 'library' && libraryStatus().ready ? 'library' : 'appdata';
}
/** moves one item's files (original + playable copies) to App Data or the Library folder; the old files go only after the copy is complete */
export async function moveMediaFiles(m, to) {
  if (to !== 'library' && to !== 'appdata') throw new HttpError(400, 'Unknown location');
  if ((m.location || 'appdata') === to) return false;
  if (to === 'library' && !libraryStatus().ready) throw new HttpError(409, 'The Library folder isn\'t set up. Map a folder to /library in the container settings first.', 'library_missing');
  const n = { ...m, location: to };
  const pairs = [[originalPath(m), originalPath(n)], [copyPath(m, 'mp4'), copyPath(n, 'mp4')], [copyPath(m, 'jpg'), copyPath(n, 'jpg')]];
  const done = [];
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
      const tmp = `${dst}.moving`;
      await fs.promises.copyFile(src, tmp);
      const got = await fs.promises.stat(tmp);
      if (got.size !== st.size) throw new Error('copy incomplete');
      await fs.promises.rename(tmp, dst);
      done.push([src, dst]);
    }
  } catch (e) {
    for (const [, dst] of done) await fs.promises.unlink(dst).catch(() => {});
    throw new HttpError(500, `Couldn't move the files: ${e.message}`);
  }
  return { done, commit: async () => { for (const [src] of done) await fs.promises.unlink(src).catch(() => {}); } };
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
