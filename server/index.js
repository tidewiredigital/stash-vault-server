import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import { PORT, PUBLIC_DIR, ROOT, VERSION, INTERNAL_TOKEN, MEDIA_DIR, CONFIG_DIR } from './config.js';
import { getSetting } from './db.js';
import { authRouter, requireUnlocked } from './auth.js';
import { mediaRouter, internalRaw, purgeOldTrash } from './routes/media.js';
import { collectionsRouter } from './routes/collections.js';
import { systemRouter } from './routes/system.js';
import { syncRouter } from './routes/sync.js';
import { extractRouter } from './routes/extract.js';
import { overviewRouter } from './routes/overview.js';
import { storageRouter, resumeStorageSwitch } from './routes/storage.js';
import { resumeExtractJobs, mergeSourceTags } from './extract.js';
import { detectHw, cleanupHlsDir } from './transcode.js';
import { iconPng, manifest } from './branding.js';
import { HttpError, rmrf } from './util.js';
import { DIRS } from './config.js';
import { purgeQuarantine } from './quarantine.js';
import { eventsHandler } from './events.js';
import { dualServer, certFingerprint } from './tls.js';
import { securityRouter, requireHttpsMiddleware } from './security.js';
import { shareRouter, publicShareRouter, sharePage, startShareSweeper, serviceWorker } from './routes/share.js';
import { changesHandler, notifyChanges, purgeRemovedLog } from './livesync.js';
import { close as closeDoor } from './door.js';

const app = express();
app.locals.INTERNAL_TOKEN = INTERNAL_TOKEN;
// the server is reached directly on the LAN: never believe X-Forwarded-* headers (they'd let anyone fake HTTPS or an IP)
app.set('trust proxy', false);
app.disable('x-powered-by');
app.use(cookieParser());
app.use(requireHttpsMiddleware);
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// ---------- internal (ffmpeg reading encrypted originals) ----------
app.get('/internal/raw/:id', internalRaw);

// ---------- branding / PWA ----------
app.get('/manifest.webmanifest', (req, res) => { res.setHeader('Content-Type', 'application/manifest+json'); res.setHeader('Cache-Control', 'no-cache'); res.json(manifest()); });
const iconRoute = (size) => async (req, res, next) => {
  try { res.setHeader('Content-Type', 'image/png'); res.setHeader('Cache-Control', 'no-cache'); res.send(await iconPng(size)); } catch (e) { next(e); }
};
app.get(['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'], iconRoute(180));
app.get('/icon-192.png', iconRoute(192));
app.get('/icon-512.png', iconRoute(512));
app.get('/favicon.ico', iconRoute(64));
app.get('/icon-preview/:key', async (req, res, next) => {
  try { res.setHeader('Content-Type', 'image/png'); res.setHeader('Cache-Control', 'no-cache'); res.send(await iconPng(120, req.params.key)); } catch (e) { next(e); }
});

// ---------- vendor modules from node_modules ----------
const VENDOR = {
  'preact.mjs': 'node_modules/preact/dist/preact.mjs',
  'hooks.mjs': 'node_modules/preact/hooks/dist/hooks.mjs',
  'htm.mjs': 'node_modules/htm/dist/htm.mjs',
  'hls.mjs': 'node_modules/hls.js/dist/hls.light.min.mjs',
  'webauthn.js': 'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js',
};
app.get('/vendor/:name', (req, res) => {
  const f = Object.hasOwn(VENDOR, req.params.name) ? VENDOR[req.params.name] : null;
  if (!f) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type(req.params.name.endsWith('.mjs') ? 'application/javascript' : 'application/javascript');
  res.sendFile(path.join(ROOT, f));
});

// ---------- API ----------
// Cross-site requests never reach the API.
const sameOrigin = (req) => {
  const o = req.headers.origin;
  if (!o) return true;
  try { const h = new URL(o).host; return h === req.headers.host || h === String(req.headers['x-forwarded-host'] || '').split(',')[0].trim(); } catch { return false; }
};
// nothing under /api is ever a page: even if a response is HTML or SVG (e.g. from the media proxy), it can't run script
app.use(['/api', '/internal'], (req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'");
  next();
});
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) return res.status(403).json({ error: 'Cross-origin request blocked' });
  next();
});
app.use('/api', express.json({ limit: '4mb' }));
app.use('/api/auth', authRouter);
// share links: the public side needs no sign-in (it only ever hands out encrypted bytes), and is rate limited
app.use('/api/s', publicShareRouter);
app.use('/api', notifyChanges);
app.get('/api/events', requireUnlocked, eventsHandler);
// optional download module: present only in private full builds (server/arr); the public server runs without it
const arr = await import('./arr/routes.js').catch((e) => { if (e.code !== 'ERR_MODULE_NOT_FOUND') console.error('downloads module:', e); return null; });
if (arr) app.use('/api/arr', requireUnlocked, arr.arrRouter);
app.get('/api/sync/changes', requireUnlocked, changesHandler);
app.use('/api/sync', requireUnlocked, syncRouter);
app.use('/api/shares', requireUnlocked, shareRouter);
app.use('/api/security', requireUnlocked, securityRouter);
app.use('/api', requireUnlocked, extractRouter, mediaRouter, collectionsRouter, systemRouter, overviewRouter, storageRouter);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// ---------- share link viewer (public) ----------
app.get('/s/sw.js', serviceWorker);
app.get('/s/:id', ...sharePage);

// ---------- static app ----------
app.use(express.static(PUBLIC_DIR, { index: false, maxAge: 0, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
const indexHtml = () => fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
  .replaceAll('{{APP_NAME}}', escapeHtml(getSetting('app.name')))
  .replaceAll('{{VERSION}}', VERSION)
  .replaceAll('{{ICON_V}}', encodeURIComponent(getSetting('app.icon')));
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// only the app's own scripts run on the page (and its two small inline ones, by their exact contents): if a name or
// caption ever got past the escaping, it still couldn't run script
const inlineHashes = (html) => [...html.matchAll(/<script(?: type="importmap")?>([\s\S]*?)<\/script>/g)]
  .map((m) => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
app.get('*', (req, res) => {
  const html = indexHtml();
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Security-Policy', `script-src 'self' ${inlineHashes(html)}; object-src 'none'; base-uri 'none'; worker-src 'self' blob:; frame-ancestors 'self'`);
  res.type('html').send(html);
});

// ---------- errors ----------
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err instanceof HttpError ? err.status : err.status || 500;
  if (status >= 500) console.error(`[error] ${req.method} ${req.path}:`, err.stack || err.message);
  if (res.headersSent) return res.destroy();
  // a server fault's own text (file paths, tool output, internal addresses) stays in the log
  res.status(status).json({ error: status >= 500 && !(err instanceof HttpError) ? 'Something went wrong on the server. Try again.' : err.message || 'Server error', code: err.code });
});

// ---------- server ----------
const httpServer = http.createServer(app);
httpServer.requestTimeout = 0;
httpServer.headersTimeout = 120_000;
httpServer.keepAliveTimeout = 65_000;
// HTTP (web page) and HTTPS (the iOS app, pinned self-signed certificate) share one port; no websockets
const server = dualServer(httpServer, app, (req, socket) => socket.destroy());

server.listen(PORT, async () => {
  console.log(`Stash ${VERSION} listening on :${PORT}`);
  console.log(`  config: ${CONFIG_DIR}\n  media:  ${MEDIA_DIR}`);
  if (certFingerprint()) console.log(`  https:  same port, certificate SHA-256 ${certFingerprint().match(/../g).slice(0, 8).join(':')}…`);
  await cleanupHlsDir().catch(() => {});
  await rmrf(DIRS.work); fs.mkdirSync(DIRS.work, { recursive: true });
  // uploads cut off by a restart can't be finished (the list of them lived in memory): their pieces would stay forever
  await rmrf(DIRS.uploads); fs.mkdirSync(DIRS.uploads, { recursive: true });
  try { mergeSourceTags(); } catch (e) { console.error('source tag merge:', e.message); }
  resumeExtractJobs();
  try { resumeStorageSwitch(); } catch (e) { console.error('storage resume:', e.message); }
  // left over from when the server had its own web browser (profile, cookies, VPN configs)
  for (const old of ['browser', 'vpn', path.join('tmp', 'browser-downloads')]) await rmrf(path.join(CONFIG_DIR, old)).catch(() => {});
  const hw = await detectHw();
  console.log(`  video:  ${hw.vaapi ? 'Intel VAAPI/QuickSync hardware transcoding available' : hw.device ? `GPU device present but VAAPI test failed (${hw.error || 'unknown'})` : 'no /dev/dri — CPU transcoding'}`);
  purgeOldTrash().catch(() => {});
  purgeQuarantine().catch(() => {});
  startShareSweeper();
  try { purgeRemovedLog(); } catch { /* not yet */ }
  setInterval(() => { purgeOldTrash().catch(() => {}); purgeQuarantine().catch(() => {}); try { purgeRemovedLog(); } catch { /* busy */ } }, 3 * 3600_000).unref();
});

async function shutdown(sig) {
  console.log(`${sig} received, shutting down`);
  closeDoor();
  server.closeAll();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
