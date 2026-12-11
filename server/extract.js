import http from 'node:http';
import https from 'node:https';
// Send to Server: media extraction on your server. The app sends a page address (plus the media links it
// saw on the page and, optionally, that site's sign-in cookies); the server downloads the photos and videos
// itself and imports them. No browser engine is involved: the page is read as plain HTML.
//
// Security notes
// - Every address fetched (page, media, each redirect hop, every HLS playlist/key/segment) passes the network
//   guard, unless the owner turned on extract.allowLocal.
// - Cookies are secrets: they live only in memory (keyed by job id), are sent only to the page's own site and
//   are dropped when the job ends. They are never written to the database, disk or logs.
import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import sharp from 'sharp';
import { fileTypeFromFile } from 'file-type';
import { DIRS, FFMPEG } from './config.js';
import { db, getSetting, now } from './db.js';
import { assertPublicUrl, publicLookup } from './netguard.js';
import { importFile, resolveDest } from './importer.js';
import { ffprobe } from './mediatools.js';
import { startActivity } from './activity.js';
import { keyLoaded } from './storage.js';
import { randomId, rmrf, run, safeName, extOf, IMAGE_EXT, VIDEO_EXT } from './util.js';
import { isMaster, pickVariant, downloadMediaPlaylist } from './hls.js';
import { features } from './features.js';

const MAX_RUNNING = 2;
const PER_JOB = 4;
const MAX_CANDIDATES = 1000;
const PAGE_MAX = 10 * 1024 * 1024;
const PLAYLIST_MAX = 5 * 1024 * 1024;
const SEGMENT_MAX = 50 * 1024 * 1024;
const DEFAULT_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
// 'picked': exactly the items you chose in the app's review list (the page isn't searched again)
export const GRABS = new Set(['all', 'images', 'videos', 'picked']);
export const KINDS = new Set(['image', 'video', 'audio', 'stream']);

const secrets = new Map(); // job id -> { cookies } (memory only)
const running = new Map(); // job id -> { ac: AbortController, job }

// ---------- jobs table ----------
const toJob = (r) => ({
  id: r.id, url: r.url, title: r.title || '', grab: r.grab, status: r.status,
  found: { images: r.found_images || 0, videos: r.found_videos || 0 },
  imported: r.imported || 0, skipped: r.skipped || 0, failed: r.failed || 0,
  errors: JSON.parse(r.errors || '[]'), mediaIds: JSON.parse(r.media_ids || '[]'),
  createdAt: r.created_at, updatedAt: r.updated_at,
});
const rowOf = (vault, id) => db.prepare('SELECT * FROM extract_jobs WHERE id = ? AND vault = ?').get(String(id), vault);

/** what a running job is doing right now (not stored): reading the page, downloading (with bytes), importing */
function withLive(j) {
  const l = running.get(j.id)?.job?.live;
  return l && j.status === 'running' ? { ...j, live: { ...l } } : j;
}
export function listJobs(vault, limit = 50) {
  const n = Math.max(1, Math.min(200, Number(limit) || 50));
  return db.prepare('SELECT * FROM extract_jobs WHERE vault = ? ORDER BY created_at DESC LIMIT ?').all(vault, n).map(toJob).map(withLive);
}
export function getJob(vault, id) { const r = rowOf(vault, id); return r ? withLive(toJob(r)) : null; }

export function createJob(vault, { url, title, grab, albumId, newAlbum, media, cookies, userAgent }) {
  const id = randomId(9);
  const t = now();
  db.prepare(`INSERT INTO extract_jobs (id, vault, url, title, grab, album_id, new_album, media, user_agent, status, errors, media_ids, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'queued','[]','[]',?,?)`)
    .run(id, vault, url, title || null, grab, albumId || null, newAlbum || null, JSON.stringify(media || []), userAgent || null, t, t);
  if (cookies?.length) secrets.set(id, { cookies });
  // keep the list from growing forever
  db.prepare(`DELETE FROM extract_jobs WHERE vault = ? AND status IN ('done','failed','cancelled') AND id NOT IN
    (SELECT id FROM extract_jobs WHERE vault = ? ORDER BY created_at DESC LIMIT 300)`).run(vault, vault);
  setImmediate(schedule);
  return { jobId: id, createdAt: t };
}

/** cancel a queued/running job, or remove a finished one */
export function deleteJob(vault, id) {
  const r = rowOf(vault, id);
  if (!r) return false;
  secrets.delete(r.id);
  if (r.status === 'queued' || r.status === 'running') {
    const live = running.get(r.id);
    if (live) { live.job.status = 'cancelled'; live.ac.abort(new Error('Cancelled')); }
    db.prepare("UPDATE extract_jobs SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now(), r.id);
  } else db.prepare('DELETE FROM extract_jobs WHERE id = ?').run(r.id);
  return true;
}

/** after a restart: unfinished jobs run again (their cookies are gone by then) */
export function resumeExtractJobs() {
  // a job that was running when the server stopped starts again, but not for ever: one that was cut off twice may be
  // what stops the server (a page built to make it crash), so it ends there instead of crashing it after every start
  db.prepare(`UPDATE extract_jobs SET status = 'failed', errors = ? WHERE status = 'running' AND restarts >= 2`)
    .run(JSON.stringify(['Stopped: the server restarted twice while this was running']));
  db.prepare("UPDATE extract_jobs SET status = 'queued', restarts = restarts + 1 WHERE status = 'running'").run();
  schedule();
}
setInterval(() => schedule(), 15_000).unref();

function schedule() {
  // an encrypted library whose key isn't loaded can't import yet: wait until the owner signs in
  if (getSetting('library.encrypt') && !keyLoaded()) return;
  while (running.size < MAX_RUNNING) {
    const r = db.prepare(`SELECT * FROM extract_jobs WHERE status = 'queued' ${running.size ? `AND id NOT IN (${[...running.keys()].map(() => '?').join(',')})` : ''} ORDER BY created_at LIMIT 1`)
      .get(...running.keys());
    if (!r) return;
    db.prepare("UPDATE extract_jobs SET status = 'running', updated_at = ? WHERE id = ?").run(now(), r.id);
    const ac = new AbortController();
    const job = { ...toJob(r), status: 'running', vault: r.vault, albumId: r.album_id, newAlbum: r.new_album, media: JSON.parse(r.media || '[]'), userAgent: r.user_agent };
    running.set(r.id, { ac, job });
    runJob(job, ac.signal)
      .catch((e) => { if (job.status === 'running') { job.status = 'failed'; addError(job, e.message); } })
      .finally(() => {
        save(job);
        running.delete(job.id);
        secrets.delete(job.id);
        rmrf(path.join(DIRS.work, `extract-${job.id}`));
        setImmediate(schedule);
      });
  }
}

function save(job) {
  // a cancel (written by deleteJob) is never overwritten; a removed job stays removed
  db.prepare(`UPDATE extract_jobs SET title = ?, status = CASE WHEN status = 'cancelled' THEN status ELSE ? END, found_images = ?, found_videos = ?,
    imported = ?, skipped = ?, failed = ?, errors = ?, media_ids = ?, updated_at = ? WHERE id = ?`)
    .run(job.title || null, job.status, job.found.images, job.found.videos, job.imported, job.skipped, job.failed,
      JSON.stringify(job.errors), JSON.stringify(job.mediaIds), now(), job.id);
}
function addError(job, msg) {
  msg = String(msg || 'Error').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (job.errors.length < 20 && !job.errors.includes(msg)) job.errors.push(msg);
}

// ---------- guarded fetching ----------
const sameSite = (a, b) => siteOf(a) === siteOf(b);
/** rough registrable domain: last two labels, three for things like example.co.uk (es.site.com and de.site.com are both site.com) */
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'mil', 'nic']);
export function siteOf(host) {
  const p = String(host || '').toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '').split('.');
  if (p.length <= 2 || /^\d+$/.test(p[p.length - 1])) return p.join('.');
  const n = p[p.length - 1].length === 2 && SECOND_LEVEL.has(p[p.length - 2]) ? 3 : 2;
  return p.slice(-n).join('.');
}

/** older versions tagged with the full host (source:es.site.com): merge those into source:site.com. Safe to run every start. */
export function mergeSourceTags() {
  const tags = db.prepare("SELECT id, vault, name FROM tags WHERE name LIKE 'source:%'").all();
  let merged = 0;
  db.transaction(() => {
    for (const t of tags) {
      const host = t.name.slice(7), want = `source:${siteOf(host)}`;
      if (!host || want === t.name) continue;
      db.prepare('INSERT OR IGNORE INTO tags (vault, name) VALUES (?,?)').run(t.vault, want);
      const to = db.prepare('SELECT id FROM tags WHERE vault = ? AND name = ?').get(t.vault, want).id;
      db.prepare('INSERT OR IGNORE INTO media_tags (media_id, tag_id) SELECT media_id, ? FROM media_tags WHERE tag_id = ?').run(to, t.id);
      db.prepare('DELETE FROM media_tags WHERE tag_id = ?').run(t.id);
      db.prepare('DELETE FROM tags WHERE id = ?').run(t.id);
      merged++;
    }
  })();
  return merged;
}
const domainMatch = (host, domain) => { const d = String(domain || '').toLowerCase().replace(/^\./, ''); return !!d && (host === d || host.endsWith(`.${d}`)); };

export function cookieHeaderFor(jobId, pageUrl, url) {
  const c = secrets.get(jobId)?.cookies;
  if (!c?.length) return null;
  const page = new URL(pageUrl); const u = new URL(url);
  const host = u.hostname.toLowerCase();
  if (!sameSite(host, page.hostname.toLowerCase())) return null;
  const t = Date.now();
  const list = c.filter((k) => domainMatch(host, k.domain) && u.pathname.startsWith(k.path || '/') && (!k.secure || u.protocol === 'https:')
    && (!k.expires || k.expires > t));
  return list.length ? list.map((k) => `${k.name}=${k.value}`).join('; ') : null;
}

async function checkUrl(u) {
  if (getSetting('extract.allowLocal')) {
    let x; try { x = new URL(u); } catch { throw new Error('Bad address'); }
    if (!/^https?:$/.test(x.protocol)) throw new Error('Only http and https addresses are supported');
    return x;
  }
  return assertPublicUrl(u);
}

/**
 * GET with node:http(s) instead of fetch(): Node's fetch crashes the whole process (an assertion inside undici) when a
 * site closes the connection while a slow consumer — e.g. writing a large video to disk — has the body paused.
 * Returns a small fetch-like response: { status, ok, headers.get(), body.cancel(), body.getReader() }.
 */
function httpGet(url, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    // the address connected to is checked again at connect time (checkUrl's lookup alone can be rebound)
    const lookup = getSetting('extract.allowLocal') ? undefined : publicLookup;
    const req = mod.get(u, { headers, signal, lookup }, (msg) => {
      let it = null;
      const iter = () => (it ||= msg[Symbol.asyncIterator]());
      const cancel = async () => { msg.destroy(); };
      resolve({
        status: msg.statusCode,
        ok: msg.statusCode >= 200 && msg.statusCode < 300,
        headers: { get: (n) => { const v = msg.headers[String(n).toLowerCase()]; return Array.isArray(v) ? v.join(', ') : (v ?? null); } },
        body: {
          cancel,
          getReader: () => ({
            read: async () => { const r = await iter().next(); return { done: !!r.done, value: r.value }; },
            releaseLock() {},
            cancel,
          }),
        },
      });
    });
    req.on('error', reject);
  });
}

/**
 * fetch with the guard on every hop. opts: { job, signal, referer, range, timeout }
 * Returns { res, url (final) }. The timeout covers waiting for the response; the caller handles body stalls.
 */
async function guardedFetch(url, { job, signal, referer, range, timeout = 30_000 }) {
  let cur = url;
  for (let hop = 0; hop <= 5; hop++) {
    await checkUrl(cur);
    const headers = { 'User-Agent': job.userAgent || DEFAULT_UA, Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9' };
    if (referer) headers.Referer = referer;
    if (range) headers.Range = `bytes=${range.start}-${range.end}`;
    const ck = cookieHeaderFor(job.id, job.url, cur);
    if (ck) headers.Cookie = ck;
    // the timeout covers waiting for the response only, not a long video body (readBody has its own stall timer)
    const tc = new AbortController();
    const timer = setTimeout(() => tc.abort(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), timeout);
    let res;
    try { res = await httpGet(cur, { headers, signal: AbortSignal.any([signal, tc.signal]) }); }
    finally { clearTimeout(timer); }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      res.body?.cancel().catch(() => {});
      if (!loc) throw new Error(`Redirect without an address (${res.status})`);
      cur = new URL(loc, cur).href;
      continue;
    }
    if (!res.ok) { res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
    return { res, url: cur };
  }
  throw new Error('Too many redirects');
}

/** read a response body with a size cap and a 60 s stall timeout; onChunk(buf) or collect into a Buffer */
async function readBody(res, { signal, max, onChunk, first }) {
  const reader = res.body.getReader();
  const chunks = []; let n = 0;
  const take = async (b) => {
    n += b.length;
    if (n > max) throw Object.assign(new Error('Too large'), { tooLarge: true });
    if (onChunk) await onChunk(b); else chunks.push(b);
  };
  let stall;
  const stallP = new Promise((_, no) => { stall = { no }; });
  stallP.catch(() => {});
  let timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => stall.no(new Error('Download stalled')), 60_000); };
  const onAbort = () => stall.no(signal.reason || new Error('Cancelled'));
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (first) await take(first);
    for (;;) {
      arm();
      const { done, value } = await Promise.race([reader.read(), stallP]);
      if (done) break;
      await take(Buffer.from(value));
    }
  } catch (e) { reader.cancel().catch(() => {}); throw e; }
  finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); }
  return onChunk ? n : Buffer.concat(chunks);
}

/** read the first chunk (to sniff HLS/HTML), with the same 60 s stall timeout as readBody */
async function firstChunk(res) {
  const reader = res.body.getReader();
  let timer;
  const stall = new Promise((_, no) => { timer = setTimeout(() => no(new Error('Download stalled')), 60_000); });
  try {
    const { value } = await Promise.race([reader.read(), stall]);
    return value ? Buffer.from(value) : Buffer.alloc(0);
  } catch (e) { reader.cancel().catch(() => {}); throw e; }
  finally { clearTimeout(timer); reader.releaseLock(); }
}

// ---------- page parsing ----------
function bestFromSrcset(s) {
  let best = null; let bestW = -1;
  for (const part of String(s || '').split(/,\s+(?=\S)/)) {
    const [u, d] = part.trim().split(/\s+/);
    if (!u) continue;
    const w = d ? (d.endsWith('w') ? parseFloat(d) : d.endsWith('x') ? parseFloat(d) * 1000 : 0) : 0;
    if (w > bestW) { bestW = w; best = u; }
  }
  return best;
}

const IMG_EXT_RE = /\.(jpe?g|png|gif|webp|avif|heic|bmp|tiff?|jxl)(\?|#|$)/i;
const VID_EXT_RE = /\.(mp4|m4v|mov|webm|mkv)(\?|#|$)/i;
export function kindFromUrl(u) {
  const p = (() => { try { return new URL(u).pathname.toLowerCase(); } catch { return String(u).toLowerCase(); } })();
  if (/\.m3u8$/.test(p) || /\.mpd$/.test(p)) return 'stream';
  if (/\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/.test(p)) return 'audio';
  const e = extOf(p);
  if (VIDEO_EXT.has(e)) return 'video';
  if (IMAGE_EXT.has(e)) return 'image';
  return null;
}

/** HTML → { title, media: [{ url, kind }] } */
export function parsePage(html, pageUrl) {
  const $ = cheerio.load(html);
  let base = pageUrl;
  const b = $('base[href]').attr('href');
  if (b) { try { base = new URL(b, pageUrl).href; } catch { /* keep */ } }
  const out = [];
  const add = (u, kind, poster) => {
    if (!u) return;
    u = String(u).trim();
    if (!u || /^(data|blob|javascript|about):/i.test(u)) return;
    try {
      const x = new URL(u, base);
      if (!/^https?:$/.test(x.protocol)) return;
      x.hash = '';
      const byUrl = kindFromUrl(x.href);
      const m = { url: x.href, kind: kind === 'video' && byUrl === 'stream' ? 'stream' : kind || byUrl };
      if (poster) { try { m.poster = new URL(poster, base).href; } catch { /* ignore */ } }
      out.push(m);
    } catch { /* ignore */ }
  };
  $('img').each((_, el) => {
    const e = $(el);
    const set = e.attr('data-srcset') || e.attr('srcset');
    add(bestFromSrcset(set) || e.attr('data-src') || e.attr('data-lazy-src') || e.attr('data-original') || e.attr('src'), 'image');
  });
  $('picture source').each((_, el) => add(bestFromSrcset($(el).attr('data-srcset') || $(el).attr('srcset')), 'image'));
  $('video').each((_, el) => {
    const e = $(el);
    const poster = e.attr('poster') || e.attr('data-poster');
    for (const u of [e.attr('src'), e.attr('data-src')]) add(u, 'video', poster);
    e.find('source').each((__, s) => add($(s).attr('src') || $(s).attr('data-src'), /mpegurl|dash/i.test($(s).attr('type') || '') ? 'stream' : 'video', poster));
  });
  $('audio').each((_, el) => {
    const e = $(el);
    if (e.attr('src')) add(e.attr('src'), 'audio');
    e.find('source').each((__, s) => add($(s).attr('src'), 'audio'));
  });
  for (const p of ['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image']) $(`meta[property="${p}"], meta[name="${p}"]`).each((_, el) => add($(el).attr('content'), 'image'));
  for (const p of ['og:video', 'og:video:url', 'og:video:secure_url']) $(`meta[property="${p}"], meta[name="${p}"]`).each((_, el) => add($(el).attr('content'), 'video'));
  $('link[rel~="image_src"]').each((_, el) => add($(el).attr('href'), 'image'));
  // gallery links straight to full-size files, and streams
  $('a[href]').each((_, el) => {
    const h = $(el).attr('href');
    let k = null; try { k = kindFromUrl(new URL(h, base).href); } catch { /* ignore */ }
    if (k) add(h, k);
  });
  // stream addresses inside inline player configs
  for (const u of findM3u8(html)) add(u, 'stream');
  const title = ($('meta[property="og:title"]').attr('content') || $('title').first().text() || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return { title, media: out };
}

export function mergeCandidates(lists, grab) {
  if (!features.pageVideo) grab = 'images';   // images only on this server (see features.js)
  const seen = new Set(); const out = [];
  for (const list of lists) {
    for (const m of list) {
      let u; try { const x = new URL(m.url); x.hash = ''; u = x.href; } catch { continue; }
      if (seen.has(u)) continue;
      const kind = KINDS.has(m.kind) ? m.kind : kindFromUrl(u) || 'image';
      if (grab === 'images' && kind !== 'image') continue;
      if (grab === 'videos' && kind === 'image') continue;
      seen.add(u);
      const o = { url: u, kind };
      if (typeof m.poster === 'string' && /^https?:/i.test(m.poster)) o.poster = m.poster;
      out.push(o);
      if (out.length >= MAX_CANDIDATES) return out;
    }
  }
  return out;
}

// ---------- downloading ----------
const HLS_TYPES = /^(application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/(x-)?mpegurl)$/;
const DASH_TYPES = /^application\/dash\+xml$/;
const CT_EXT = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/heic': 'heic',
  'image/heif': 'heif', 'image/bmp': 'bmp', 'image/tiff': 'tif', 'image/jxl': 'jxl', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'video/x-matroska': 'mkv', 'video/mp2t': 'ts', 'video/3gpp': '3gp', 'video/ogg': 'ogv', 'video/x-m4v': 'm4v', 'video/x-flv': 'flv', 'video/mpeg': 'mpg',
};
class Skip extends Error {}

function fileNameFor(url, ct, idx) {
  let base = '';
  try { base = decodeURIComponent(path.basename(new URL(url).pathname)); } catch { /* ignore */ }
  base = safeName(base || `media-${idx}`, 100);
  const want = CT_EXT[ct];
  const have = extOf(base);
  if (want && have !== want && !(want === 'jpg' && have === 'jpeg')) base = `${base.replace(/\.[^.]*$/, '') || 'media'}.${want}`;
  else if (!have) base = `${base}.bin`;
  return base;
}

async function downloadOne(job, c, idx, ctx) {
  const { signal, dir } = ctx;
  if (/\.mpd(\?|$)/i.test(c.url)) throw new Skip("DASH streams aren't supported yet");
  if (c.kind === 'audio') throw new Skip("Audio isn't supported by the library yet");
  const maxBytes = Number(getSetting('extract.maxBytes')) || 4 * 1024 ** 3;
  const { res, url: finalUrl } = await guardedFetch(c.url, { job, signal, referer: job.url });
  const ct = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const len = Number(res.headers.get('content-length')) || 0;
  if (DASH_TYPES.test(ct)) { res.body?.cancel().catch(() => {}); throw new Skip("DASH streams aren't supported yet"); }
  // a link that turns out to be a video or a stream is never saved here, whatever the page called it
  const noVideo = () => { res.body?.cancel().catch(() => {}); return new Skip('This server saves images from pages, not videos'); };
  if (!features.pageVideo && (/^video\//.test(ct) || HLS_TYPES.test(ct))) throw noVideo();

  let first = null;
  let hls = HLS_TYPES.test(ct);
  if (!hls && !/^(image|video|audio)\//.test(ct)) {
    if (/^(text\/plain|application\/octet-stream|binary\/octet-stream|)$/.test(ct)) {
      first = await firstChunk(res);
      if (first.subarray(0, 7).toString() === '#EXTM3U') hls = true;
      else if (ct.startsWith('text/')) { res.body?.cancel().catch(() => {}); throw new Error(`not a photo or video (${ct})`); }
    } else { res.body?.cancel().catch(() => {}); throw new Error(`not a photo or video (${ct || 'unknown type'})`); }
  }
  if (!hls && /^audio\//.test(ct)) { res.body?.cancel().catch(() => {}); throw new Skip("Audio isn't supported by the library yet"); }
  if (!hls && ct === 'image/svg+xml') { res.body?.cancel().catch(() => {}); throw new Skip(''); }
  if (len > maxBytes) { res.body?.cancel().catch(() => {}); throw new Skip('Larger than the size limit'); }
  const live = job.live;
  if (live && len && !HLS_TYPES.test(ct)) live.expected += len;

  if (hls && !features.pageVideo) throw noVideo();
  if (hls) {
    const text = (await readBody(res, { signal, max: PLAYLIST_MAX, first })).toString('utf8');
    return { file: await downloadHls(job, text, finalUrl, path.join(dir, `${idx}`), ctx, maxBytes), kind: 'video', name: `${safeName(path.basename(new URL(c.url).pathname).replace(/\.m3u8$/i, ''), 80) || 'video'}.mp4` };
  }

  const name = fileNameFor(finalUrl, ct, idx);
  const file = path.join(dir, `${idx}-${name}`);
  const out = fs.createWriteStream(file);
  out.on('error', () => {}); // a full disk etc. reaches us through the write/end callbacks; unhandled it would kill the server
  try {
    await readBody(res, { signal, max: maxBytes, first, onChunk: (b) => { if (live) live.bytes += b.length; return new Promise((ok, no) => out.write(b, (e) => (e ? no(e) : ok()))); } });
  } catch (e) { if (e.tooLarge) throw new Skip('Larger than the size limit'); throw e; }
  finally { await new Promise((r) => out.end(r)); }
  if (out.errored) throw out.errored;
  // a web page served with a media type (error pages, hotlink blockers) is not a photo
  const head = await fs.promises.open(file, 'r').then(async (fh) => { try { const b = Buffer.alloc(256); const { bytesRead } = await fh.read(b, 0, 256, 0); return b.subarray(0, bytesRead).toString('latin1'); } finally { await fh.close(); } });
  if (/^\s*<(!doctype|html|head|body|\?xml|!--)/i.test(head)) throw new Error('not a photo or video (web page)');
  // octet-stream: only keep it if the bytes really are a photo or video
  let kind = ct.startsWith('image/') ? 'image' : 'video';
  if (!/^(image|video)\//.test(ct)) {
    const ft = await fileTypeFromFile(file).catch(() => null);
    if (!ft || !/^(image|video)\//.test(ft.mime)) throw new Error('not a photo or video');
    kind = ft.mime.startsWith('image/') ? 'image' : 'video';
  }
  if (!features.pageVideo) {
    // judged by the bytes themselves, not by what the site called them (a video served as image/jpeg stays out)
    const real = kind === 'image' ? await fileTypeFromFile(file).catch(() => null) : null;
    if (kind !== 'image' || !real || !real.mime.startsWith('image/')) {
      await fs.promises.unlink(file).catch(() => {});
      throw new Skip('This server saves images from pages, not videos');
    }
  }
  return { file, kind, name };
}

async function downloadHls(job, text, playlistUrl, outBase, ctx, maxBytes) {
  const { signal } = ctx;
  const fetchText = async (u) => {
    const { res, url } = await guardedFetch(u, { job, signal, referer: job.url });
    return { text: (await readBody(res, { signal, max: PLAYLIST_MAX })).toString('utf8'), url };
  };
  // one segment / key / init section is held in memory, so each is capped well below the whole-video limit
  const fetchBuf = async (u, { range, maxBytes: max } = {}) => {
    const { res } = await guardedFetch(u, { job, signal, referer: job.url, range });
    try { return await readBody(res, { signal, max: Math.min(max || maxBytes, SEGMENT_MAX) }); }
    catch (e) { if (e.tooLarge) throw new Error('A stream segment is too large'); throw e; }
  };
  let base = playlistUrl;
  let audioUrl = null;
  for (let depth = 0; isMaster(text); depth++) {
    if (depth > 2) throw new Error('Stream playlist nests too deeply');
    const v = pickVariant(text, base);
    audioUrl = audioUrl || v.audioUrl;
    ({ text, url: base } = await fetchText(v.url));
  }
  const io = { fetchBuf, signal, maxBytes, concurrency: PER_JOB, onProgress: (d, n) => ctx.onStream?.(d, n) };
  const video = await downloadMediaPlaylist(text, base, `${outBase}.v`, io);
  let audio = null;
  if (audioUrl) {
    const a = await fetchText(audioUrl);
    audio = await downloadMediaPlaylist(a.text, a.url, `${outBase}.a`, { ...io, maxBytes: maxBytes - video.bytes });
  }
  const out = `${outBase}.mp4`;
  // local files only: a stream whose segments are really a playlist must not make ffmpeg fetch addresses itself
  // and the bytes are read as the kind of video they're meant to be (never guessed: a guess could take them for a playlist)
  const fmt = (x) => (x.fmp4 ? 'mp4' : 'mpegts');
  const args = ['-v', 'error', '-y', '-protocol_whitelist', 'file,pipe', '-f', fmt(video), '-i', video.file];
  if (audio) args.push('-protocol_whitelist', 'file,pipe', '-f', fmt(audio), '-i', audio.file, '-map', '0:v?', '-map', '1:a?');
  args.push('-c', 'copy');
  if (!video.fmp4 || (audio && !audio.fmp4)) args.push('-bsf:a', 'aac_adtstoasc');
  args.push('-movflags', '+faststart', out);
  try {
    await run(FFMPEG, args, { timeout: 30 * 60_000 });
  } catch (e) {
    throw new Error(e.code === 'ENOENT' ? 'ffmpeg is not installed on the server' : `could not save the stream (${String(e.stderr || e.message).split('\n').filter(Boolean).pop()?.slice(0, 120) || 'ffmpeg failed'})`);
  } finally {
    fs.promises.unlink(video.file).catch(() => {});
    if (audio) fs.promises.unlink(audio.file).catch(() => {});
  }
  return out;
}

/** photo smaller than the minimum / video shorter than the minimum (when minimums apply) → reason string, else null */
async function filterReason(file, kind, minimums = true) {
  if (kind === 'image') {
    const min = minimums ? Number(getSetting('extract.minImage')) || 0 : 0;
    if (!min) return null;
    try {
      const m = await sharp(file, { animated: false, limitInputPixels: 268_402_689 }).metadata();
      if (m.width && m.height && Math.min(m.width, m.height) < min) return 'small';
    } catch { /* a format sharp can't read (HEIC…) is left to the importer */ }
    return null;
  }
  let probe;
  try { probe = await ffprobe(file); } catch { return null; }
  if (!probe.streams?.some((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)) return "Audio isn't supported by the library yet";
  const min = minimums ? Number(getSetting('extract.minVideoSec')) || 0 : 0;
  const dur = Number(probe.format?.duration) || 0;
  if (min && dur > 0 && dur < min) return 'short';
  return null;
}

/** fetch and parse the job's page → media found in it (errors are noted on the job, not thrown, unless cancelled) */
async function readPage(job, signal) {
  const pageMedia = [];
  try {
    const pageSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const { res, url: finalUrl } = await guardedFetch(job.url, { job, signal: pageSignal });
    const ct = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (/html|xml/.test(ct) || !ct) {
      const html = (await readBody(res, { signal: pageSignal, max: PAGE_MAX })).toString('utf8');
      const p = parsePage(html, finalUrl);
      if (!job.title && p.title) job.title = p.title;
      pageMedia.push(...p.media);
    } else {
      // the address itself is a photo, video or stream
      res.body?.cancel().catch(() => {});
      pageMedia.push({ url: job.url, kind: HLS_TYPES.test(ct) ? 'stream' : ct.startsWith('image/') ? 'image' : ct.startsWith('audio/') ? 'audio' : 'video' });
    }
  } catch (e) {
    if (signal.aborted) throw e;
    addError(job, `Couldn't read the page: ${e.message}`);
  }
  return pageMedia;
}

/**
 * Review before saving: read the page the same way a job would and list what's on it, without downloading anything.
 * The cookies (if any) are used for this one request and dropped.
 */
export async function previewPage({ url, title, grab, media, cookies, userAgent }) {
  const job = { id: `preview-${randomId(9)}`, url, title: title || '', userAgent, errors: [] };
  if (cookies?.length) secrets.set(job.id, { cookies });
  try {
    const pageMedia = await readPage(job, AbortSignal.timeout(45_000));
    const items = mergeCandidates([media || [], pageMedia], grab === 'picked' ? 'all' : grab);
    return { title: job.title || new URL(url).hostname, items, errors: job.errors, minImage: Number(getSetting('extract.minImage')) || 0 };
  } finally {
    secrets.delete(job.id);
  }
}

// ---------- one job ----------
async function runJob(job, signal) {
  const host = new URL(job.url).hostname;
  const act = startActivity(job.vault, 'extract', `Send to Server: ${host}`);
  const dir = path.join(DIRS.work, `extract-${job.id}`);
  await fs.promises.mkdir(dir, { recursive: true });
  job.found = { images: 0, videos: 0 }; job.imported = 0; job.skipped = 0; job.failed = 0; job.errors = []; job.mediaIds = [];
  job.live = { phase: 'reading', done: 0, total: 0, bytes: 0, expected: 0, downloading: 0, importing: 0 };
  try {
    // 1. the page (not again for a list you picked: those are exactly the items to save)
    const pageMedia = job.grab === 'picked' ? [] : await readPage(job, signal);
    if (!job.title) job.title = host;

    // 2. candidates
    const list = mergeCandidates([job.media, pageMedia], job.grab === 'picked' ? 'all' : job.grab);
    job.found = { images: list.filter((c) => c.kind === 'image').length, videos: list.filter((c) => c.kind !== 'image').length };
    save(job);
    if (!list.length) {
      if (!job.errors.length) addError(job, 'No photos or videos found on the page');
      job.status = 'failed';
      act.fail(job.errors[0]);
      return;
    }

    // 3. download, filter, import
    const dest = resolveDest(job.vault, { albumIds: job.albumId ? [job.albumId] : [], newAlbumName: job.newAlbum, tags: [`source:${siteOf(host)}`] });
    let done = 0;
    Object.assign(job.live, { phase: 'downloading', total: list.length });
    const progress = () => { job.live.done = done; act.update({ progress: done / list.length, detail: `${done} / ${list.length}` }); };
    const ctx = { signal, dir, onStream: (d, n) => { job.live.parts = d; job.live.partsTotal = n; } };
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(PER_JOB, list.length) }, async () => {
      while (i < list.length && !signal.aborted) {
        const k = i++;
        const c = list[k];
        let file = null;
        try {
          job.live.downloading++;
          let got;
          try { got = await downloadOne(job, c, k, ctx); } finally { job.live.downloading--; }
          file = got.file;
          if (signal.aborted) break;
          // items you picked yourself aren't held to the size/length minimums
          const why = await filterReason(file, got.kind, job.grab !== 'picked');
          if (why) throw new Skip(why === 'small' || why === 'short' ? '' : why);
          job.live.importing++; if (!job.live.downloading) job.live.phase = 'importing';
          let r;
          try { r = await importFile(file, { vault: job.vault, name: got.name, mode: 'move', dest, source: 'extract', sourceUrl: job.url, sourceName: job.title }); }
          finally { job.live.importing--; if (job.live.downloading) job.live.phase = 'downloading'; }
          file = null;
          if (r.duplicate) job.skipped++;
          else { job.imported++; job.mediaIds.push(r.media.id); }
        } catch (e) {
          if (signal.aborted) break;
          if (e instanceof Skip) { job.skipped++; if (e.message) addError(job, `${shortName(c.url)}: ${e.message}`); }
          else { job.failed++; addError(job, `${shortName(c.url)}: ${e.name === 'TimeoutError' ? 'timed out' : e.message}`); }
        } finally {
          if (file) fs.promises.unlink(file).catch(() => {});
        }
        done++;
        progress();
        save(job);
      }
    }));
    if (signal.aborted) { job.status = 'cancelled'; act.fail('Cancelled'); return; }
    job.status = job.imported || job.skipped || !job.failed ? 'done' : 'failed';
    const summary = `${job.imported} imported${job.skipped ? `, ${job.skipped} skipped` : ''}${job.failed ? `, ${job.failed} failed` : ''}`;
    if (job.status === 'done') act.done(summary); else act.fail(job.errors[0] || summary);
  } catch (e) {
    if (signal.aborted) { job.status = 'cancelled'; act.fail('Cancelled'); return; }
    job.status = 'failed';
    addError(job, e.message);
    act.fail(e);
  } finally {
    await rmrf(dir);
  }
}

function shortName(u) {
  try { const x = new URL(u); const b = decodeURIComponent(path.basename(x.pathname)) || x.hostname; return b.slice(0, 60); } catch { return 'item'; }
}

/** stream addresses (…​.m3u8) inside a page's text, found in one pass (a regular expression here could be made to run
 * for hours by a page built for it, and the whole server waits while one runs) */
export function findM3u8(html, max = 200) {
  const s = String(html).replace(/\\\//g, '/');
  const low = s.toLowerCase();
  const stop = (c) => c === undefined || c === '"' || c === "'" || c === '<' || c === '>' || c === '\\' || /\s/.test(c);
  const out = [];
  let i = 0; let floor = 0; let looked = 0;
  while (out.length < max && looked < 5000 && (i = low.indexOf('.m3u8', i)) !== -1) {
    looked++;
    let st = i;
    const lim = Math.max(floor, i - 2048);
    while (st > lim && !stop(s[st - 1])) st--;
    const run = low.slice(st, i);
    const h = Math.min(...['https://', 'http://'].map((p) => { const x = run.indexOf(p); return x < 0 ? Infinity : x; }));
    let e = i + 5;
    if (s[e] === '?') { e++; while (e < s.length && e - i < 4096 && !stop(s[e])) e++; }
    if (h !== Infinity && st + h + 7 < i) out.push(s.slice(st + h, e));
    floor = e; i = e;
  }
  return out;
}
