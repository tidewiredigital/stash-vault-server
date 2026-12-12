// Security check: facts about this server the iOS app turns into a checklist with suggestions,
// plus the optional "require HTTPS" switch (plain HTTP stays allowed unless you turn this on).
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db, getSetting, setSetting, now } from './db.js';
import { HttpError, ah, sha256 } from './util.js';
import { VERSION, CONFIG_DIR } from './config.js';
import { encryptionConfigured, keyLoaded } from './storage.js';
import { certFingerprint } from './tls.js';

const loopback = (req) => /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress || '');

/** Reject plain-HTTP requests when "require HTTPS" is on (this machine itself is always allowed: health check). */
export function requireHttpsMiddleware(req, res, next) {
  if (!getSetting('security.requireHttps') || req.socket.encrypted || loopback(req) || false) return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/ws/')) {
    return res.status(403).json({ error: 'This server only accepts HTTPS connections', code: 'https_required' });
  }
  return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
}

const modeOf = (f) => { try { return fs.statSync(f).mode & 0o777; } catch { return null; } };

export const securityRouter = express.Router();

securityRouter.get('/report', ah(async (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');
  const counts = db.prepare(`SELECT COUNT(*) total, SUM(encrypted = 1) server, SUM(encrypted = 2) e2e, SUM(encrypted = 0) plain
    FROM media WHERE vault = 'main' AND deleted_at IS NULL`).get();
  const week = now() - 7 * 86_400_000;
  const breakins = db.prepare('SELECT kind, COUNT(*) n FROM breakins WHERE ts > ? GROUP BY kind').all(week);
  const keyFile = path.join(CONFIG_DIR, 'tls', 'key.pem');
  const dbFile = path.join(CONFIG_DIR, 'stash.db');
  res.json({
    version: VERSION,
    connection: { https: !!certFingerprint(), thisRequestSecure: !!req.socket.encrypted, requireHttps: !!getSetting('security.requireHttps') },
    encryption: {
      enabled: !!getSetting('library.encrypt'), configured: encryptionConfigured(), keyLoaded: keyLoaded(),
      total: counts.total || 0, serverEncrypted: counts.server || 0, endToEnd: counts.e2e || 0, plain: counts.plain || 0,
    },
    auth: {
      pinLength: getSetting('auth.pinLength', 4),
      decoy: !!getSetting('auth.decoyPinHash'),
      passkeys: db.prepare('SELECT COUNT(*) c FROM credentials').get().c,
      sessions: db.prepare('SELECT COUNT(*) c FROM sessions').get().c,
      lockGraceSeconds: getSetting('lock.grace'),
    },
    breakinsLastWeek: Object.fromEntries(breakins.map((b) => [b.kind, b.n])),
    privacy: { stripGps: !!getSetting('library.stripGps') },
    container: {
      runningAsRoot: typeof process.getuid === 'function' ? process.getuid() === 0 : false,
      tlsKeyPrivate: modeOf(keyFile) == null ? null : (modeOf(keyFile) & 0o077) === 0,
      databasePrivate: modeOf(dbFile) == null ? null : (modeOf(dbFile) & 0o007) === 0,
    },
  });
}));

/** how this browser reaches the server: used by the "Secure This Browser" step after setup */
securityRouter.get('/connection', (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');
  res.json({ secure: !!req.socket.encrypted, https: !!certFingerprint(), fingerprint: certFingerprint(), requireHttps: !!getSetting('security.requireHttps') });
});

/** turn "require HTTPS" on/off — only over HTTPS, so you can't lock yourself out */
securityRouter.post('/settings', (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');
  if (typeof req.body?.requireHttps === 'boolean') {
    if (req.body.requireHttps && !req.socket.encrypted) throw new HttpError(400, 'Connect over HTTPS before requiring it');
    // turning it on signs out every other session: one made over plain HTTP may have been seen on the network
    // (the app signs in again by itself, over HTTPS)
    if (req.body.requireHttps && !getSetting('security.requireHttps') && req.session?.id) db.prepare('DELETE FROM sessions WHERE id != ?').run(req.session.id);
    setSetting('security.requireHttps', req.body.requireHttps);
  }
  if (typeof req.body?.stripGps === 'boolean') setSetting('library.stripGps', req.body.stripGps);
  res.json({ ok: true });
});

/** sign out one device */
securityRouter.delete('/sessions/:ref', (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');
  const target = db.prepare('SELECT id FROM sessions').all().find((x) => sha256(`ref:${x.id}`).slice(0, 16) === String(req.params.ref));
  if (!target || target.id === req.session.id) throw new HttpError(400, 'Not that one');
  db.prepare('DELETE FROM sessions WHERE id = ?').run(target.id);
  res.json({ ok: true });
});

/** sign out every other device (all sessions except this one) */
securityRouter.post('/signout-others', (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');
  const n = db.prepare('DELETE FROM sessions WHERE id != ?').run(req.session.id).changes;
  res.json({ ok: true, removed: n });
});
