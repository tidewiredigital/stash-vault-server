import net from 'node:net';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
export const bad = (msg, code) => new HttpError(400, msg, code);
export const notFound = (msg = 'Not found') => new HttpError(404, msg);

/** wrap async express handlers */
export const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** run a command, collect stdout/stderr */
export function run(cmd, args, { input, timeout = 0, cwd, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = []; const err = []; let size = 0;
    let timer;
    if (timeout) timer = setTimeout(() => { p.kill('SIGKILL'); }, timeout);
    p.stdout.on('data', (d) => { size += d.length; if (size < maxBuffer) out.push(d); });
    p.stderr.on('data', (d) => { if (err.length < 200) err.push(d); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      const stderr = Buffer.concat(err).toString();
      if (code === 0) resolve({ stdout, stderr });
      else { const e = new Error(`${path.basename(cmd)} exited ${code}: ${stderr.slice(-800)}`); e.stdout = stdout; e.stderr = stderr; e.code = code; reject(e); }
    });
    if (input) p.stdin.end(input); else p.stdin.end();
  });
}

export const randomId = (n = 16) => crypto.randomBytes(n).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

export async function moveFile(src, dst) {
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  try { await fs.promises.rename(src, dst); }
  catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fs.promises.copyFile(src, dst);
    await fs.promises.unlink(src);
  }
}

export async function rmrf(p) { await fs.promises.rm(p, { recursive: true, force: true }).catch(() => {}); }

export function safeName(name, max = 180) {
  let s = String(name || 'file').replace(/[\/\\\0<>:"|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  if (s.startsWith('.')) s = '_' + s;
  if (s.length > max) {
    const ext = path.extname(s);
    s = s.slice(0, max - ext.length) + ext;
  }
  return s || 'file';
}

export const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'avif', 'bmp', 'tif', 'tiff', 'jxl', 'dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'rw2', 'raf', 'svg', 'psd', 'jfif', 'ico']);
export const VIDEO_EXT = new Set(['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'ts', 'm2ts', 'mts', '3gp', 'ogv', 'vob', 'f4v', 'asf', 'rm', 'rmvb', 'divx', 'mxf']);
export const ARCHIVE_EXT = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'cbz', 'cbr']);
export const RAW_EXT = new Set(['dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'rw2', 'raf']);

export const extOf = (name) => path.extname(String(name || '')).slice(1).toLowerCase();
export function mediaKindForExt(ext) {
  if (ext === 'gif') return 'gif';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  return null;
}

export async function walk(dir, out = []) {
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function clientIp(req) {
  // the socket address only: forwarded-for headers are set by the client and can't be trusted on a LAN server
  return String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

/** an address for counting: IPv4 as is, IPv6 by its /64 */
export function addrKey(ip) {
  const a = String(ip || '').replace(/^::ffff:(?=\d+\.)/, '');
  if (!net.isIPv6(a)) return a;
  const [head, tail = ''] = a.split('::');
  const h = head ? head.split(':') : []; const t = tail ? tail.split(':') : [];
  const full = a.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return `${full.slice(0, 4).map((x) => (parseInt(x, 16) || 0).toString(16)).join(':')}::/64`;
}

export function parseCookieHeader(h = '') {
  const out = {};
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function humanSize(n) {
  if (!n && n !== 0) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

/** Simple serial job queue with concurrency */
export class Queue {
  constructor(concurrency = 1) { this.c = concurrency; this.running = 0; this.items = []; }
  push(fn) {
    return new Promise((resolve, reject) => { this.items.push({ fn, resolve, reject }); this._next(); });
  }
  get size() { return this.items.length + this.running; }
  _next() {
    while (this.running < this.c && this.items.length) {
      const { fn, resolve, reject } = this.items.shift();
      this.running++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => { this.running--; this._next(); });
    }
  }
}
