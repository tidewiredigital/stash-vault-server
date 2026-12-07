// Private share links (2.11). The app encrypts copies of the photos and videos you share with a fresh random key and
// sends only the encrypted bytes here; the key travels in the link's #fragment, which browsers never send to a server.
// This server is a plain store for those encrypted pieces: it can't open them, and it enforces when a link ends
// (expiry, a number of views, or you turning it off), then deletes the pieces.
//
// Signed-in app (per vault, like everything else):
//   POST   /api/shares                    { expiresIn, maxViews, items, bytes, kdf } → { id }
//   PUT    /api/shares/:id/blob/:name     raw encrypted bytes ("manifest", "<n>.f" file, "<n>.t" thumbnail)
//   POST   /api/shares/:id/finish         → the link starts working
//   GET    /api/shares                    → this vault's links (no keys: the server never has them)
//   DELETE /api/shares/:id                → turn a link off now (its pieces are deleted)
//   GET    /api/shares/info               → limits and the address links are made with
//   PUT    /api/shares/settings           { publicUrl } (main vault)
// Anyone with the link (no sign-in, rate limited):
//   GET    /s/:id                         → the viewer page (decrypts in the browser)
//   GET    /api/s/:id                     → { expiresAt, viewsLeft, kdf, items }
//   POST   /api/s/:id/open                → uses one view → { token, manifest }
//   GET    /api/s/:id/blob/:name          (X-Share-Token header) → encrypted bytes
//
// Links for anyone (2.13): a link made with reach "anyone" can also be opened from outside the home, through the share
// door (see door.js): a separate, internal-only web server that answers nothing but those links, published on a temporary
// https address while at least one of them is alive, and shut as soon as the last one ends. Such links last 15 minutes,
// 1 hour or 1 day at most.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { db, now, getSetting, setSetting } from '../db.js';
import { ah, bad, HttpError, randomId, clientIp, rmrf, addrKey } from '../util.js';
import { CONFIG_DIR, PUBLIC_DIR } from '../config.js';
import { emit } from '../events.js';
import * as door from '../door.js';

export const SHARES_DIR = path.join(CONFIG_DIR, 'shares');
fs.mkdirSync(SHARES_DIR, { recursive: true });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** the only lifetimes a link can have */
export const LIFETIMES = [HOUR, DAY, 7 * DAY, 30 * DAY];
/** links anyone can open from anywhere end quickly */
export const OUTSIDE_LIFETIMES = [15 * 60_000, HOUR, DAY];
/** whether links for anyone are allowed on this server (Settings › Share Links in the app) */
const outsideAllowed = () => getSetting('shares.outside', '1') !== '0';
// 2.14: videos stream in the viewer (a piece at a time), so they're no longer limited by the browser's memory
const GB = 1024 ** 3;
export const LIMITS = {
  items: 200,
  fileBytes: 10 * GB + 8 * 1024 * 1024,   // one photo or video, encrypted (10 GB plus the encryption overhead)
  thumbBytes: 4 * 1024 * 1024,
  manifestBytes: 1024 * 1024,
  shareBytes: 20 * GB,
  maxViews: 1000,
};
/** all links of the server together */
const totalLimit = () => Number(getSetting('shares.maxTotalBytes', 100 * GB)) || 100 * GB;
/** space the server keeps free for everything else */
const KEEP_FREE = 5 * GB;
async function freeBytes() {
  try { const st = await fs.promises.statfs(SHARES_DIR); return st.bavail * st.bsize; } catch { return Infinity; }
}
/** a view's pieces can be fetched for this long after it was opened (shorter for links anyone can open) */
const TOKEN_TTL = HOUR;
const OUTSIDE_TOKEN_TTL = 20 * 60_000;
/** an upload that never finished is removed after this */
const PENDING_TTL = 3 * HOUR;
/** a link that ended stays listed (without its pieces) this long, so the app can show it ended */
const TOMBSTONE_TTL = 7 * DAY;

const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const NAME_RE = /^(manifest|\d{1,3}\.[ft])$/;
const MAGIC = 'STS1';

const dirOf = (id) => path.join(SHARES_DIR, id);
const fileOf = (id, name) => path.join(SHARES_DIR, id, name);

/** why a link no longer works, or null while it does */
function endedReason(s, t = now()) {
  if (s.state !== 'ready') return s.state === 'pending' ? 'pending' : 'ended';
  if (s.revoked_at) return 'revoked';
  if (s.expires_at <= t) return 'expired';
  if (s.max_views && s.views >= s.max_views) return 'used';
  return null;
}
const MESSAGES = {
  revoked: 'This link was turned off by the person who shared it.',
  expired: 'This link has expired.',
  used: 'This link has already been opened as many times as it allows.',
  ended: 'This link is no longer available.',
};

/** delete a link's encrypted pieces now; the row stays a little longer so the app can show that it ended */
async function purgeBlobs(id) {
  db.prepare('UPDATE shares SET purged = 1, ended_at = COALESCE(ended_at, ?) WHERE id = ?').run(now(), id);
  await rmrf(dirOf(id));
}

// ---------- view tokens (in memory: a restart only means the viewer page has to be opened again) ----------
// A view's token stays good while it's being used (a long video keeps fetching), and lapses after a while unused;
// never past the link's end.
const tokens = new Map(); // token → { id, exp, ttl, end, outside }
function issueToken(s) {
  const t = randomId(24);
  const ttl = s.outside ? OUTSIDE_TOKEN_TTL : TOKEN_TTL;
  tokens.set(t, { id: s.id, ttl, end: s.expires_at, outside: !!s.outside, exp: Math.min(now() + ttl, s.expires_at) });
  return t;
}
function tokenOk(t, id) {
  const x = tokens.get(String(t || ''));
  if (!x || x.id !== id || x.exp <= now()) return false;
  x.exp = Math.min(now() + x.ttl, x.end);
  return true;
}
/** whether someone is still loading a link (a view in use) */
const inUse = (id) => { const t = now(); for (const x of tokens.values()) if (x.id === id && x.exp > t) return true; return false; };

// ---------- rate limits for the public part ----------
// counted per address over 10 minutes (an IPv6 address counts per /64, the block one home or phone gets), with a
// separate, tighter count for wrong guesses. Each link also has its own budget, counted only for requests that got
// past the link (and token) check, so strangers hammering made-up addresses can't use up anyone's links.
const WINDOW = 10 * 60_000;
const buckets = new Map();
function hit(key, limit) {
  const t = now();
  let b = buckets.get(key);
  if (!b || t - b.start > WINDOW) { b = { n: 0, start: t }; buckets.set(key, b); }
  b.n++;
  return b.n <= limit;
}
function over(key, limit) {
  const b = buckets.get(key);
  return !!b && now() - b.start <= WINDOW && b.n >= limit;
}
export const RATE = { page: 120, open: 40, blob: 3000, miss: 20, link: 20000 };
const MAX_BUCKETS = 50_000;
/** who is asking: through the share door, the visitor's address as the tunnel reports it (only the tunnel can reach the door) */
const ipOf = (req) => addrKey(req.doorIp || clientIp(req));
const tooMany = (res) => {
  res.setHeader('Retry-After', '600');
  return res.status(429).json({ error: 'Too many requests. Try again in a few minutes.', code: 'rate_limited' });
};
function limiter(kind) {
  return (req, res, next) => {
    // a flood of new addresses can't grow memory without end: past the cap, new visitors wait for the sweep
    if (buckets.size > MAX_BUCKETS) sweepBuckets();
    if (buckets.size > MAX_BUCKETS) return tooMany(res);
    const ip = ipOf(req);
    if (over(`miss:${ip}`, RATE.miss) || !hit(`${kind}:${ip}`, RATE[kind])) return tooMany(res);
    next();
  };
}
const miss = (req) => hit(`miss:${ipOf(req)}`, RATE.miss);
/** the link's own budget, used once a request is known to be for a real link */
const linkBudget = (s) => {
  if (!hit(`link:${s.id}`, RATE.link)) throw new HttpError(429, 'This link is very busy right now. Try again in a few minutes.', 'rate_limited');
};
function sweepBuckets() { const t = now(); for (const [k, b] of buckets) if (t - b.start > WINDOW) buckets.delete(k); }

// ---------- proof of the key (and password) ----------
// The link's address alone (it shows in logs and proxies) isn't enough to open it: the viewer proves it has the key
// from the #fragment, and for password links that it has the password, by sending values only those can make. The
// server keeps just their hashes. Wrong passwords are counted per link, so they can't be guessed one after another.
const PW_MAX = 20;
const HASH_RE = /^[0-9a-f]{64}$/;
function proofMatches(given, wantHex) {
  const g = /^[A-Za-z0-9_-]{43}$/.test(String(given || '')) ? Buffer.from(String(given), 'base64url') : null;
  if (!g || g.length !== 32) return false;
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(g).digest(), Buffer.from(wantHex, 'hex'));
}

/** look a link up for the public side: 404 when it doesn't exist (counted as a miss), 410 when it ended */
function publicShare(req, { allowUsed = false } = {}) {
  const id = String(req.params.id || '');
  const s = ID_RE.test(id) ? db.prepare('SELECT * FROM shares WHERE id = ?').get(id) : null;
  // the share door opens only links made for anyone; a home-only link doesn't exist there
  if (!s || s.state === 'pending' || (req.viaDoor && (!s.outside || !outsideAllowed()))) { miss(req); throw new HttpError(404, 'This link doesn\'t exist.', 'not_found'); }
  const why = endedReason(s);
  if (why && !(allowUsed && why === 'used')) {
    if (!s.purged && why !== 'used') purgeBlobs(s.id).catch(() => {});
    throw new HttpError(410, MESSAGES[why] || MESSAGES.ended, why);
  }
  return s;
}

// ---------- the signed-in app ----------
export const shareRouter = express.Router();

/** the address a link starts with: the one you set (e.g. a reverse proxy with a real certificate), else the app uses its own */
shareRouter.get('/info', (req, res) => {
  res.json({
    version: 1,
    publicUrl: getSetting('shares.publicUrl', '') || '',
    lifetimes: LIFETIMES.map((x) => x / 1000),
    maxItems: LIMITS.items, maxFileBytes: LIMITS.fileBytes - 8 * 1024 * 1024, maxShareBytes: LIMITS.shareBytes, maxViews: LIMITS.maxViews,
    outside: {
      available: door.available(), allowed: outsideAllowed(), lifetimes: OUTSIDE_LIFETIMES.map((x) => x / 1000),
      open: !!door.address(),
    },
  });
});

shareRouter.put('/settings', (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');
  if (typeof req.body?.outside === 'boolean') {
    setSetting('shares.outside', req.body.outside ? '1' : '0');
    door.sync();
    if (req.body.publicUrl === undefined) return res.json({ ok: true, outside: outsideAllowed() });
  }
  const u = String(req.body?.publicUrl ?? '').trim().replace(/\/+$/, '');
  if (u) {
    let x;
    try { x = new URL(u); } catch { throw bad('That doesn\'t look like a web address'); }
    if (!/^https?:$/.test(x.protocol) || x.username || x.password || x.search || x.hash) throw bad('Use an address like https://photos.example.com');
  }
  setSetting('shares.publicUrl', u || null);
  res.json({ ok: true, publicUrl: u });
});

const usedBytes = () => db.prepare('SELECT COALESCE(SUM(bytes), 0) b FROM shares WHERE purged = 0').get().b;

shareRouter.post('/', ah(async (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');
  const b = req.body || {};
  const life = Number(b.expiresIn) * 1000;
  const outside = b.reach === 'anyone';
  if (outside) {
    if (!outsideAllowed()) throw bad('Links for anyone are turned off on your server (Settings › Share Links)', 'outside_off');
    if (!getSetting('shares.publicUrl', '') && !door.available()) throw bad('Your server can\'t make links for anyone. Update it to the latest version.', 'outside_unavailable');
    if (!OUTSIDE_LIFETIMES.includes(life)) throw bad('Choose 15 minutes, 1 hour or 1 day');
  } else if (!LIFETIMES.includes(life)) throw bad('Choose 1 hour, 1 day, 7 days or 30 days');
  const maxViews = b.maxViews == null || b.maxViews === 0 ? null : Number(b.maxViews);
  if (maxViews !== null && (!Number.isInteger(maxViews) || maxViews < 1 || maxViews > LIMITS.maxViews)) throw bad('Views must be between 1 and 1000');
  const items = Number(b.items);
  if (!Number.isInteger(items) || items < 1 || items > LIMITS.items) throw bad(`A link can hold 1 to ${LIMITS.items} items`);
  const bytes = Number(b.bytes) || 0;
  if (bytes < 0 || bytes > LIMITS.shareBytes) throw bad('That is too much for one link (20 GB at most)');
  if (usedBytes() + bytes > totalLimit()) throw bad('Your server\'s space for share links is full. Turn off some links first.', 'shares_full');
  if (bytes > (await freeBytes()) - KEEP_FREE) throw bad('Your server doesn\'t have enough free space for this link.', 'disk_full');
  // the password's salt and work factor (public by design); the password itself never comes here
  let kdf = null;
  if (b.kdf) {
    const salt = String(b.kdf.salt || ''); const it = Number(b.kdf.iterations);
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(salt) || !Number.isInteger(it) || it < 100_000 || it > 5_000_000) throw bad('Bad password settings');
    kdf = JSON.stringify({ alg: 'PBKDF2-SHA256', salt, iterations: it });
  }
  sweep().catch(() => {});
  const id = randomId(16); // 128 random bits, 22 characters
  await fs.promises.mkdir(dirOf(id), { recursive: true });
  db.prepare('INSERT INTO shares (id, vault, state, created_at, expires_at, max_views, items, kdf, outside) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, req.vault, 'pending', now(), now() + life, maxViews, items, kdf, outside ? 1 : 0);
  // start opening the door now, so it's ready by the time the upload finishes
  if (outside && !getSetting('shares.publicUrl', '')) door.open().catch(() => {});
  res.json({ id });
}));

function ownShare(req) {
  const id = String(req.params.id || '');
  const s = ID_RE.test(id) ? db.prepare('SELECT * FROM shares WHERE id = ? AND vault = ?').get(id, req.vault) : null;
  if (!s) throw new HttpError(404, 'Not found');
  return s;
}

shareRouter.put('/:id/blob/:name', ah(async (req, res) => {
  const s = ownShare(req);
  if (s.state !== 'pending') throw bad('This link is already finished');
  const name = String(req.params.name);
  if (!NAME_RE.test(name)) throw bad('Bad piece name');
  if (name !== 'manifest' && Number(name.split('.')[0]) >= s.items) throw bad('Bad piece name');
  const max = name === 'manifest' ? LIMITS.manifestBytes : name.endsWith('.t') ? LIMITS.thumbBytes : LIMITS.fileBytes;
  const declared = Number(req.headers['content-length']);
  if (declared > max) { req.resume(); throw new HttpError(413, 'Too big'); }
  const file = fileOf(s.id, name);
  const tmp = `${file}.part`;
  let size = 0; let head = Buffer.alloc(0);
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    req.on('data', (d) => {
      size += d.length;
      if (head.length < 4) head = Buffer.concat([head, d.subarray(0, 4 - head.length)]);
      if (size > max || s.bytes + size > LIMITS.shareBytes) { req.unpipe(out); out.destroy(); req.destroy(); reject(new HttpError(413, 'Too big')); }
    });
    req.pipe(out);
    out.on('finish', resolve); out.on('error', reject); req.on('error', reject);
  }).catch(async (e) => { await fs.promises.unlink(tmp).catch(() => {}); throw e; });
  // pieces are only ever encrypted Stash share data: anything else is refused (this is not a file host)
  const ok = name === 'manifest' ? size >= 29 : head.toString('latin1') === MAGIC && size >= 16;
  if (!ok) { await fs.promises.unlink(tmp).catch(() => {}); throw bad('Not encrypted share data'); }
  const prev = await fs.promises.stat(file).then((x) => x.size).catch(() => 0);
  await fs.promises.rename(tmp, file);
  db.prepare('UPDATE shares SET bytes = bytes + ? WHERE id = ?').run(size - prev, s.id);
  res.json({ ok: true, size });
}));

shareRouter.post('/:id/finish', ah(async (req, res) => {
  const s = ownShare(req);
  if (s.state !== 'pending') return res.json({ ok: true, expiresAt: s.expires_at });
  if (!fs.existsSync(fileOf(s.id, 'manifest'))) throw bad('The link has no contents yet');
  // hashes of the key proof and the password proof (older apps don't send them; those links open with the address)
  const openHash = String(req.body?.openHash || '').toLowerCase();
  const pwHash = String(req.body?.pwHash || '').toLowerCase();
  if ((openHash && !HASH_RE.test(openHash)) || (pwHash && !HASH_RE.test(pwHash))) throw bad('Bad link proof');
  if (pwHash && !s.kdf) throw bad('Bad link proof');
  // a link for anyone starts with your own public address when you set one, else the share door's
  let base;
  if (s.outside) {
    base = getSetting('shares.publicUrl', '') || '';
    if (!base) {
      try { base = await door.open(); } catch (e) {
        throw new HttpError(503, `Couldn't open the address for people outside your home: ${e.message}`, 'door_failed');
      }
    }
  }
  db.prepare("UPDATE shares SET state = 'ready', open_hash = ?, pw_hash = ? WHERE id = ?").run(openHash || null, pwHash || null, s.id);
  emit(req.vault, 'shares');
  res.json({ ok: true, expiresAt: s.expires_at, ...(base ? { base } : {}) });
}));

const listOut = (s) => {
  const why = endedReason(s);
  return {
    id: s.id, createdAt: s.created_at, expiresAt: s.expires_at, maxViews: s.max_views, views: s.views,
    items: s.items, bytes: s.purged ? 0 : s.bytes, password: !!s.kdf, revokedAt: s.revoked_at, anyone: !!s.outside,
    status: why === 'pending' ? 'uploading' : why || 'active',
  };
};

shareRouter.get('/', (req, res) => {
  const rows = db.prepare('SELECT * FROM shares WHERE vault = ? ORDER BY created_at DESC LIMIT 500').all(req.vault);
  // the address links for anyone start with right now (the share door's changes each time it opens)
  res.json({ shares: rows.map(listOut), base: getSetting('shares.publicUrl', '') || door.address() || null });
});

shareRouter.get('/:id', (req, res) => res.json(listOut(ownShare(req))));

shareRouter.delete('/:id', ah(async (req, res) => {
  const s = ownShare(req);
  if (s.state === 'pending') {
    db.prepare('DELETE FROM shares WHERE id = ?').run(s.id);
    await rmrf(dirOf(s.id));
  } else {
    db.prepare('UPDATE shares SET revoked_at = COALESCE(revoked_at, ?), ended_at = COALESCE(ended_at, ?) WHERE id = ?').run(now(), now(), s.id);
    for (const [t, x] of tokens) if (x.id === s.id) tokens.delete(t);
    await purgeBlobs(s.id);
  }
  door.sync();
  emit(req.vault, 'shares');
  res.json({ ok: true });
}));

// ---------- anyone with the link ----------
export const publicShareRouter = express.Router();

publicShareRouter.get('/:id', limiter('page'), (req, res) => {
  const s = publicShare(req);
  linkBudget(s);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    expiresAt: s.expires_at,
    viewsLeft: s.max_views ? Math.max(0, s.max_views - s.views) : null,
    kdf: s.kdf ? JSON.parse(s.kdf) : null,
    items: s.items,
  });
});

publicShareRouter.post('/:id/open', limiter('open'), ah(async (req, res) => {
  const s = publicShare(req);
  linkBudget(s);
  if (s.open_hash && !proofMatches(req.headers['x-share-proof'], s.open_hash)) {
    miss(req);
    throw new HttpError(403, 'This link is missing part of its key. Copy the whole link and try again.', 'key');
  }
  if (s.pw_hash) {
    if (s.pw_fails >= PW_MAX) throw new HttpError(410, 'This link was locked after too many wrong passwords.', 'pw_locked');
    if (!proofMatches(req.headers['x-share-check'], s.pw_hash)) {
      db.prepare('UPDATE shares SET pw_fails = pw_fails + 1 WHERE id = ?').run(s.id);
      throw new HttpError(401, 'Wrong password', 'password');
    }
  }
  // one view used, atomically (two people opening a one-view link at the same moment can't both get in)
  const r = db.prepare(`UPDATE shares SET views = views + 1, last_open_at = ? WHERE id = ? AND state = 'ready' AND revoked_at IS NULL
    AND expires_at > ? AND (max_views IS NULL OR views < max_views)`).run(now(), s.id, now());
  if (!r.changes) throw new HttpError(410, MESSAGES.used, 'used');
  const manifest = await fs.promises.readFile(fileOf(s.id, 'manifest')).catch(() => null);
  if (!manifest) throw new HttpError(410, MESSAGES.ended, 'ended');
  res.setHeader('Cache-Control', 'no-store');
  emit(s.vault, 'shares');
  res.json({ token: issueToken(s), manifest: manifest.toString('base64') });
}));

publicShareRouter.get('/:id/blob/:name', limiter('blob'), ah(async (req, res) => {
  // a view that was opened may finish loading even if it was the last one allowed
  const s = publicShare(req, { allowUsed: true });
  if (!tokenOk(req.headers['x-share-token'], s.id)) { miss(req); throw new HttpError(403, 'Open the link again', 'token'); }
  linkBudget(s);
  const name = String(req.params.name);
  if (!NAME_RE.test(name) || name === 'manifest') throw new HttpError(404, 'Not found');
  const file = fileOf(s.id, name);
  const st = await fs.promises.stat(file).catch(() => null);
  if (!st) throw new HttpError(404, 'Not found');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Accept-Ranges', 'bytes');
  // part of a piece: the viewer streams videos a few encrypted chunks at a time
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
  let start = 0; let end = st.size - 1;
  if (m) {
    start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    if (start >= st.size || end < start) { res.setHeader('Content-Range', `bytes */${st.size}`); return res.status(416).end(); }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
  }
  res.setHeader('Content-Length', end - start + 1);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}));

// ---------- the viewer's service worker: decrypts videos as they play (served at /s/ so it covers the viewer pages) ----------
export function serviceWorker(req, res) {
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.sendFile(path.join(PUBLIC_DIR, 'share', 'sw.js'));
}

// ---------- the viewer page ----------
const PAGE_CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' blob:", "media-src 'self' blob:",
  "connect-src 'self'", "worker-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');
let pageHtml = null;
const viewerHtml = () => {
  if (!pageHtml || process.env.NODE_ENV !== 'production') pageHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'share', 'index.html'), 'utf8');
  return pageHtml;
};

export const sharePage = [limiter('page'), (req, res) => {
  res.setHeader('Content-Security-Policy', PAGE_CSP);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  let status = 200;
  try { linkBudget(publicShare(req)); } catch (e) { status = e.status || 404; }
  res.status(status).type('html').send(viewerHtml());
}];

// ---------- clean-up ----------
let sweeping = false;
/** deletes the pieces of links that ended, uploads that never finished, and old rows */
export async function sweep() {
  if (sweeping) return;
  sweeping = true;
  try {
    const t = now();
    for (const [k, x] of tokens) if (x.exp <= t) tokens.delete(k);
    sweepBuckets();
    for (const s of db.prepare("SELECT * FROM shares WHERE state = 'pending' AND created_at < ?").all(t - PENDING_TTL)) {
      db.prepare('DELETE FROM shares WHERE id = ?').run(s.id);
      await rmrf(dirOf(s.id));
    }
    for (const s of db.prepare('SELECT * FROM shares WHERE purged = 0').all()) {
      const why = endedReason(s, t);
      // a used-up link keeps its pieces until the last view's time to load them is over
      const ttl = s.outside ? OUTSIDE_TOKEN_TTL : TOKEN_TTL;
      if (why === 'revoked' || why === 'expired' || (why === 'used' && (s.last_open_at || 0) < t - ttl && !inUse(s.id))) await purgeBlobs(s.id);
    }
    db.prepare('DELETE FROM shares WHERE purged = 1 AND COALESCE(ended_at, expires_at) < ? AND expires_at < ?').run(t - TOMBSTONE_TTL, t);
    // anything in the folder the database doesn't know (left by a crash)
    const known = new Set(db.prepare('SELECT id FROM shares WHERE purged = 0').all().map((r) => r.id));
    for (const d of await fs.promises.readdir(SHARES_DIR).catch(() => [])) {
      if (known.has(d)) continue;
      const st = await fs.promises.stat(path.join(SHARES_DIR, d)).catch(() => null);
      if (st && st.mtimeMs < t - HOUR && !db.prepare('SELECT 1 FROM shares WHERE id = ? AND purged = 0').get(d)) await rmrf(path.join(SHARES_DIR, d));
    }
  } finally { sweeping = false; door.sync(); }
}

/** whether a link for anyone is alive (or its last view is still loading): the share door stays open only while one is */
function outsideWanted() {
  if (!outsideAllowed() || getSetting('shares.publicUrl', '')) return false;
  const t = now();
  for (const x of tokens.values()) if (x.outside && x.exp > t) return true;   // someone is still watching
  return !!db.prepare(`SELECT 1 FROM shares WHERE outside = 1 AND state = 'ready' AND purged = 0 AND revoked_at IS NULL AND expires_at > ?
    AND (max_views IS NULL OR views < max_views OR last_open_at > ?) LIMIT 1`).get(t, t - OUTSIDE_TOKEN_TTL);
}

// ---------- the share door's own little web server: these links and nothing else ----------
function doorApp() {
  const d = express();
  d.disable('x-powered-by');
  d.set('trust proxy', false);
  d.use((req, res, next) => {
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) return res.status(405).end();
    req.viaDoor = true;
    // only the tunnel (inside this container) can reach the door, so its visitor address can be believed
    const v = String(req.headers['cf-connecting-ip'] || '').trim();
    if (/^[0-9a-fA-F:.]{3,45}$/.test(v)) req.doorIp = v;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Strict-Transport-Security', 'max-age=86400');
    next();
  });
  d.get('/_door', (req, res) => res.type('text').send('ok'));
  for (const f of ['viewer.js', 'viewer.css']) {
    d.get(`/share/${f}`, (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(PUBLIC_DIR, 'share', f)); });
  }
  d.get('/s/sw.js', serviceWorker);
  d.use('/api/s', (req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox; frame-ancestors 'none'");
    next();
  }, publicShareRouter);
  d.get('/s/:id', ...sharePage);
  d.use((req, res) => res.status(404).type('text').send('Not found'));
  // eslint-disable-next-line no-unused-vars
  d.use((err, req, res, next) => {
    const status = err instanceof HttpError ? err.status : err.status || 500;
    if (status >= 500) console.error('[door]', err.message);
    if (res.headersSent) return res.destroy();
    res.status(status).json({ error: status >= 500 ? 'Server error' : err.message, code: err.code });
  });
  return d;
}
door.configure({ app: doorApp(), wanted: outsideWanted });

export function startShareSweeper() {
  sweep().catch((e) => console.error('[shares]', e.message));
  setInterval(() => sweep().catch((e) => console.error('[shares]', e.message)), 5 * 60_000).unref();
  // the door shuts within half a minute of the last link for anyone ending
  setInterval(() => door.sync(), 30_000).unref();
}
