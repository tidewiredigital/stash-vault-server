// Send to Server API (media extraction on your server) and the capabilities probe the app uses to find it.
import express from 'express';
import { db, getSetting } from '../db.js';
import { VERSION } from '../config.js';
import { ah, bad, notFound } from '../util.js';
import { assertPublicUrl } from '../netguard.js';
import { createJob, listJobs, getJob, deleteJob, previewPage, GRABS, KINDS, kindFromUrl } from '../extract.js';

import { features } from '../features.js';

export const extractRouter = express.Router();

extractRouter.get('/capabilities', (req, res) => {
  const main = req.vault === 'main';
  const indexers = main && features.indexers(req);
  const downloads = main && features.downloads(req);
  res.json({ server: 'stash', version: VERSION, extract: true, extractPreview: true, storage: true, storageSwitch: true, shares: true, liveSync: true, pageVideo: features.pageVideo, siteLogins: features.siteLogins, indexers, downloads, ...(main && features.downloadsModule ? { downloadsModule: true } : {}) });
});

const PRINTABLE = /^[\x20-\x7e]*$/;
function httpUrl(u) {
  if (typeof u !== 'string' || !u || u.length > 4096) return null;
  try { const x = new URL(u.trim()); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; }
}

/** the shared request checks for a preview and a job */
async function readRequest(b) {
  const url = httpUrl(b.url);
  if (!url) throw bad('A web address (http or https) is required');
  if (!getSetting('extract.allowLocal')) await assertPublicUrl(url);
  let grab = b.grab === undefined || b.grab === null ? 'all' : String(b.grab);
  if (!GRABS.has(grab)) throw bad('grab must be "all", "images", "videos" or "picked"');
  // this server saves images from pages, never videos or streams (see features.js)
  if (!features.pageVideo) {
    if (grab === 'videos') throw bad('This server saves images from pages, not videos');
    if (grab === 'all') grab = 'images';
  }
  if (b.media !== undefined && !Array.isArray(b.media)) throw bad('media must be a list');
  if (Array.isArray(b.media) && b.media.length > 1000) throw bad('At most 1000 media links');
  const media = [];
  for (const m of b.media || []) {
    const u = httpUrl(m?.url);
    if (!u) continue;
    const o = { url: u, kind: KINDS.has(m.kind) ? m.kind : kindFromUrl(u) || 'image' };
    const poster = httpUrl(m.poster);
    if (poster) o.poster = poster;
    if (!features.pageVideo && o.kind !== 'image') continue;
    media.push(o);
  }
  if (grab === 'picked' && !media.length) throw bad(features.pageVideo ? 'Pick at least one item' : 'Pick at least one image');
  if (b.cookies !== undefined && !Array.isArray(b.cookies)) throw bad('cookies must be a list');
  const cookies = [];
  for (const c of (b.cookies || []).slice(0, 300)) {
    if (!c || typeof c.name !== 'string' || typeof c.value !== 'string' || typeof c.domain !== 'string') continue;
    if (!c.name || /[=;,\s]/.test(c.name) || !PRINTABLE.test(c.name) || !PRINTABLE.test(c.value) || c.value.includes(';') || c.name.length + c.value.length > 8192) continue;
    let expires = Number(c.expires) || 0;
    if (expires && expires < 1e12) expires *= 1000; // seconds → ms
    cookies.push({ name: c.name, value: c.value, domain: c.domain.trim().toLowerCase().slice(0, 253), path: typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/', expires, secure: !!c.secure });
  }
  // only the page's own site's cookies are kept at all
  const host = new URL(url).hostname.toLowerCase();
  const own = !features.siteLogins ? [] : cookies.filter((c) => { const d = c.domain.replace(/^\./, ''); return d && (host === d || host.endsWith(`.${d}`)); });
  const userAgent = typeof b.userAgent === 'string' && PRINTABLE.test(b.userAgent) ? b.userAgent.slice(0, 512) : null;
  const title = typeof b.title === 'string' ? b.title.replace(/\s+/g, ' ').trim().slice(0, 200) : null;
  return { url, grab, media, cookies: own, userAgent, title };
}

// what's on the page, so you can choose before anything is saved (nothing is downloaded or stored)
extractRouter.post('/extract/preview', ah(async (req, res) => {
  res.json(await previewPage(await readRequest(req.body || {})));
}));

extractRouter.post('/extract/jobs', ah(async (req, res) => {
  const b = req.body || {};
  const r = await readRequest(b);
  const albumId = b.albumId === undefined || b.albumId === null ? null : Number(b.albumId);
  if (albumId !== null && !(Number.isInteger(albumId) && albumId > 0)) throw bad('Bad albumId');
  const newAlbum = typeof b.newAlbum === 'string' && b.newAlbum.trim() ? b.newAlbum.trim().slice(0, 120) : null;
  const active = db.prepare("SELECT COUNT(*) c FROM extract_jobs WHERE vault = ? AND status IN ('queued','running')").get(req.vault).c;
  if (active >= 200) throw bad('Too many jobs waiting. Try again when some have finished.');
  res.status(202).json(createJob(req.vault, { ...r, albumId, newAlbum }));
}));

extractRouter.get('/extract/jobs', (req, res) => res.json(listJobs(req.vault, req.query.limit)));
extractRouter.get('/extract/jobs/:id', (req, res) => {
  const j = getJob(req.vault, req.params.id);
  if (!j) throw notFound('Job not found');
  res.json(j);
});
extractRouter.delete('/extract/jobs/:id', (req, res) => {
  if (!deleteJob(req.vault, req.params.id)) throw notFound('Job not found');
  res.json({ ok: true });
});
