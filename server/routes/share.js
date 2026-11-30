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
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db, now, getSetting, setSetting } from '../db.js';
import { ah, bad, HttpError, randomId, clientIp, rmrf } from '../util.js';
import { CONFIG_DIR, PUBLIC_DIR } from '../config.js';
import { emit } from '../events.js';

export const SHARES_DIR = path.join(CONFIG_DIR, 'shares');
fs.mkdirSync(SHARES_DIR, { recursive: true });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** the only lifetimes a link can have */
export const LIFETIMES = [HOUR, DAY, 7 * DAY, 30 * DAY];
export const LIMITS = {
  items: 200,
  fileBytes: 512 * 1024 * 1024 + 1024 * 1024,   // one photo or video, encrypted (512 MB plus the encryption overhead)
  thumbBytes: 4 * 1024 * 1024,
  manifestBytes: 1024 * 1024,
  shareBytes: 2 * 1024 * 1024 * 1024,
  maxViews: 1000,
};
/** all links of the server together */
const totalLimit = () => Number(getSetting('shares.maxTotalBytes', 20 * 1024 ** 3)) || 20 * 1024 ** 3;
/** a view's pieces can be fetched for this long after it was opened */
const TOKEN_TTL = HOUR;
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
const tokens = new Map(); // token → { id, exp }
function issueToken(id) {
  const t = randomId(24);
  tokens.set(t, { id, exp: now() + TOKEN_TTL });
  return t;
}
function tokenOk(t, id) {
  const x = tokens.get(String(t || ''));
  return !!x && x.id === id && x.exp > now();
}

// ---------- rate limits for the public part ----------
// counted per address over 10 minutes; a separate, tighter count for links that don't exist (guessing),
// and one for everyone together so many addresses can't hammer the server either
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
export const RATE = { page: 120, open: 40, blob: 3000, miss: 20, global: 5000 };
function limiter(kind) {
  return (req, res, next) => {
    const ip = clientIp(req);
    if (over(`miss:${ip}`, RATE.miss) || !hit(`${kind}:${ip}`, RATE[kind]) || !hit('global', RATE.global)) {
      res.setHeader('Retry-After', '600');
      return res.status(429).json({ error: 'Too many requests. Try again in a few minutes.', code: 'rate_limited' });
    }
    next();
  };
}
const miss = (req) => hit(`miss:${clientIp(req)}`, RATE.miss);

/** look a link up for the public side: 404 when it doesn't exist (counted as a miss), 410 when it ended */
function publicShare(req, { allowUsed = false } = {}) {
  const id = String(req.params.id || '');
  const s = ID_RE.test(id) ? db.prepare('SELECT * FROM shares WHERE id = ?').get(id) : null;
  if (!s || s.state === 'pending') { miss(req); throw new HttpError(404, 'This link doesn\'t exist.', 'not_found'); }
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
    maxItems: LIMITS.items, maxFileBytes: LIMITS.fileBytes - 1024 * 1024, maxShareBytes: LIMITS.shareBytes, maxViews: LIMITS.maxViews,
  });
});

shareRouter.put('/settings', (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');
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
  const b = req.body || {};
  const life = Number(b.expiresIn) * 1000;
  if (!LIFETIMES.includes(life)) throw bad('Choose 1 hour, 1 day, 7 days or 30 days');
  const maxViews = b.maxViews == null || b.maxViews === 0 ? null : Number(b.maxViews);
  if (maxViews !== null && (!Number.isInteger(maxViews) || maxViews < 1 || maxViews > LIMITS.maxViews)) throw bad('Views must be between 1 and 1000');
  const items = Number(b.items);
  if (!Number.isInteger(items) || items < 1 || items > LIMITS.items) throw bad(`A link can hold 1 to ${LIMITS.items} items`);
  const bytes = Number(b.bytes) || 0;
  if (bytes < 0 || bytes > LIMITS.shareBytes) throw bad('That is too much for one link (2 GB at most)');
  if (usedBytes() + bytes > totalLimit()) throw bad('Your server\'s space for share links is full. Turn off some links first.', 'shares_full');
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
  db.prepare('INSERT INTO shares (id, vault, state, created_at, expires_at, max_views, items, kdf) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, req.vault, 'pending', now(), now() + life, maxViews, items, kdf);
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
  if (s.state !== 'pending') return res.json({ ok: true });
  if (!fs.existsSync(fileOf(s.id, 'manifest'))) throw bad('The link has no contents yet');
  db.prepare("UPDATE shares SET state = 'ready' WHERE id = ?").run(s.id);
  emit(req.vault, 'shares');
  res.json({ ok: true, expiresAt: s.expires_at });
}));

const listOut = (s) => {
  const why = endedReason(s);
  return {
    id: s.id, createdAt: s.created_at, expiresAt: s.expires_at, maxViews: s.max_views, views: s.views,
    items: s.items, bytes: s.purged ? 0 : s.bytes, password: !!s.kdf, revokedAt: s.revoked_at,
    status: why === 'pending' ? 'uploading' : why || 'active',
  };
};

shareRouter.get('/', (req, res) => {
  const rows = db.prepare('SELECT * FROM shares WHERE vault = ? ORDER BY created_at DESC LIMIT 500').all(req.vault);
  res.json({ shares: rows.map(listOut) });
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
  emit(req.vault, 'shares');
  res.json({ ok: true });
}));

// ---------- anyone with the link ----------
export const publicShareRouter = express.Router();

publicShareRouter.get('/:id', limiter('page'), (req, res) => {
  const s = publicShare(req);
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
  // one view used, atomically (two people opening a one-view link at the same moment can't both get in)
  const r = db.prepare(`UPDATE shares SET views = views + 1, last_open_at = ? WHERE id = ? AND state = 'ready' AND revoked_at IS NULL
    AND expires_at > ? AND (max_views IS NULL OR views < max_views)`).run(now(), s.id, now());
  if (!r.changes) throw new HttpError(410, MESSAGES.used, 'used');
  const manifest = await fs.promises.readFile(fileOf(s.id, 'manifest')).catch(() => null);
  if (!manifest) throw new HttpError(410, MESSAGES.ended, 'ended');
  res.setHeader('Cache-Control', 'no-store');
  emit(s.vault, 'shares');
  res.json({ token: issueToken(s.id), manifest: manifest.toString('base64') });
}));

publicShareRouter.get('/:id/blob/:name', limiter('blob'), ah(async (req, res) => {
  // a view that was opened may finish loading even if it was the last one allowed
  const s = publicShare(req, { allowUsed: true });
  if (!tokenOk(req.headers['x-share-token'], s.id)) throw new HttpError(403, 'Open the link again', 'token');
  const name = String(req.params.name);
  if (!NAME_RE.test(name) || name === 'manifest') throw new HttpError(404, 'Not found');
  const file = fileOf(s.id, name);
  const st = await fs.promises.stat(file).catch(() => null);
  if (!st) throw new HttpError(404, 'Not found');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', st.size);
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}));

// ---------- the viewer page ----------
const PAGE_CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' blob:", "media-src 'self' blob:",
  "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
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
  try { publicShare(req); } catch (e) { status = e.status || 404; }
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
    for (const [k, b] of buckets) if (t - b.start > WINDOW) buckets.delete(k);
    for (const s of db.prepare("SELECT * FROM shares WHERE state = 'pending' AND created_at < ?").all(t - PENDING_TTL)) {
      db.prepare('DELETE FROM shares WHERE id = ?').run(s.id);
      await rmrf(dirOf(s.id));
    }
    for (const s of db.prepare('SELECT * FROM shares WHERE purged = 0').all()) {
      const why = endedReason(s, t);
      // a used-up link keeps its pieces until the last view's time to load them is over
      if (why === 'revoked' || why === 'expired' || (why === 'used' && (s.last_open_at || 0) < t - TOKEN_TTL)) await purgeBlobs(s.id);
    }
    db.prepare('DELETE FROM shares WHERE purged = 1 AND COALESCE(ended_at, expires_at) < ? AND expires_at < ?').run(t - TOMBSTONE_TTL, t);
    // anything in the folder the database doesn't know (left by a crash)
    const known = new Set(db.prepare('SELECT id FROM shares WHERE purged = 0').all().map((r) => r.id));
    for (const d of await fs.promises.readdir(SHARES_DIR).catch(() => [])) {
      if (known.has(d)) continue;
      const st = await fs.promises.stat(path.join(SHARES_DIR, d)).catch(() => null);
      if (st && st.mtimeMs < t - HOUR && !db.prepare('SELECT 1 FROM shares WHERE id = ? AND purged = 0').get(d)) await rmrf(path.join(SHARES_DIR, d));
    }
  } finally { sweeping = false; }
}

export function startShareSweeper() {
  sweep().catch((e) => console.error('[shares]', e.message));
  setInterval(() => sweep().catch((e) => console.error('[shares]', e.message)), 5 * 60_000).unref();
}
