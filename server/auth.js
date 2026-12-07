import crypto from 'node:crypto';
import express from 'express';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { db, getSetting, setSetting, now } from './db.js';
import { ah, bad, HttpError, randomId, sha256, clientIp, addrKey } from './util.js';
import { loadKeyWithPassword, encryptionConfigured, keyLoaded, rewrapKey } from './storage.js';
import { VERSION } from './config.js';

const COOKIE = 'stash_sid';
const YEAR = 365 * 24 * 3600 * 1000;

// ---------- hashing ----------
export function hashSecret(secret) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(secret), salt, 32, { N: 1 << 14, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}
export function verifySecret(secret, stored) {
  if (!stored) return false;
  const [, salt, hash] = stored.split('$');
  const h = crypto.scryptSync(String(secret), Buffer.from(salt, 'base64'), 32, { N: 1 << 14, r: 8, p: 1 });
  return crypto.timingSafeEqual(h, Buffer.from(hash, 'base64'));
}

export const isSetup = () => !!getSetting('auth.passwordHash');

// ---------- sessions ----------
const touchCache = new Map();
function loadSession(req) {
  const token = req.cookies?.[COOKIE];
  if (!token) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sha256(token));
  if (!s) return null;
  if (s.expires < now()) { db.prepare('DELETE FROM sessions WHERE id = ?').run(s.id); return null; }
  return s;
}

export function sessionFromRequest(req) {
  if (req._sessionLoaded) return req.session;
  req._sessionLoaded = true;
  req.session = loadSession(req);
  if (req.session) applyIdleLock(req.session);
  return req.session;
}

function applyIdleLock(s) {
  if (!s.unlocked) return;
  const grace = Number(getSetting('lock.grace'));
  // Client enforces the exact grace; the server is a backstop with slack for suspended tabs.
  const limit = Math.max(grace, 0) * 1000 + 90_000;
  if (now() - s.last_seen > limit) {
    db.prepare('UPDATE sessions SET unlocked = 0 WHERE id = ?').run(s.id);
    s.unlocked = 0;
  }
}

function touch(s, req) {
  const last = touchCache.get(s.id) || 0;
  if (now() - last < 10_000) return;
  touchCache.set(s.id, now());
  // the device's current address (the Safari proxy only serves devices signed in to Stash)
  db.prepare('UPDATE sessions SET last_seen = ?, ip = COALESCE(?, ip) WHERE id = ?').run(now(), req ? clientIp(req) || null : null, s.id);
}

function isSecure(req) {
  return !!req.socket?.encrypted;
}

function createSession(req, res, vault = 'main', unlocked = true) {
  const token = randomId(32);
  db.prepare('INSERT INTO sessions (id, created, last_seen, expires, unlocked, vault, ip, ua) VALUES (?,?,?,?,?,?,?,?)')
    .run(sha256(token), now(), now(), now() + YEAR, unlocked ? 1 : 0, vault, clientIp(req), String(req.headers['user-agent'] || '').slice(0, 300));
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: isSecure(req), maxAge: YEAR, path: '/' });
}

export function logBreakin(req, kind, detail = '') {
  db.prepare('INSERT INTO breakins (ts, ip, ua, kind, detail) VALUES (?,?,?,?,?)')
    .run(now(), clientIp(req), String(req.headers['user-agent'] || '').slice(0, 300), kind, String(detail).slice(0, 200));
  // the newest 1000 are kept: a flood of guesses can't grow the database without end
  db.prepare('DELETE FROM breakins WHERE id NOT IN (SELECT id FROM breakins ORDER BY ts DESC LIMIT 1000)').run();
}

// ---------- middleware ----------
export function requireAuth(req, res, next) {
  const s = sessionFromRequest(req);
  if (!s) return next(new HttpError(401, 'Not signed in', 'auth'));
  next();
}
export function requireUnlocked(req, res, next) {
  const s = sessionFromRequest(req);
  if (!s) return next(new HttpError(401, 'Not signed in', 'auth'));
  if (!s.unlocked) return next(new HttpError(403, 'Locked', 'locked'));
  touch(s, req);
  req.vault = s.vault;
  next();
}
export function requireMain(req, res, next) {
  requireUnlocked(req, res, (err) => {
    if (err) return next(err);
    if (req.session.vault !== 'main') return next(new HttpError(404, 'Not found'));
    next();
  });
}

/** For websocket upgrades */
export function sessionForUpgrade(req) {
  const cookies = Object.fromEntries(String(req.headers.cookie || '').split(';').map((p) => {
    const i = p.indexOf('='); return [p.slice(0, i).trim(), decodeURIComponent(p.slice(i + 1).trim())];
  }));
  req.cookies = cookies;
  const s = sessionFromRequest(req);
  if (!s || !s.unlocked) return null;
  touch(s);
  return s;
}

// ---------- webauthn helpers ----------
function rp(req) {
  const proto = isSecure(req) ? 'https' : 'http';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost');
  return { origin: `${proto}://${host}`, rpID: host.split(':')[0] };
}

// ---------- router ----------
export const authRouter = express.Router();

authRouter.get('/state', (req, res) => {
  const s = sessionFromRequest(req);
  res.json({
    version: VERSION,
    setup: isSetup(),
    loggedIn: !!s,
    unlocked: !!s?.unlocked,
    vault: s?.vault || null,
    pinLength: getSetting('auth.pinLength', 4),
    biometric: db.prepare('SELECT COUNT(*) c FROM credentials').get().c > 0,
    secure: isSecure(req),
    grace: getSetting('lock.grace'),
    appName: getSetting('app.name'),
    appIcon: getSetting('app.icon'),
    theme: getSetting('app.theme'),
    // only an unlocked main-vault session hears about it: telling a decoy session would give the decoy away
    encryptionLocked: !!s?.unlocked && s.vault === 'main' && encryptionConfigured() && !keyLoaded(),
    pinBlockedFor: s && s.pin_block_until > now() ? s.pin_block_until - now() : 0,
  });
});

authRouter.post('/setup', ah(async (req, res) => {
  if (isSetup()) throw bad('Already set up');
  const { username, password, pin, decoyPin, appName, appIcon } = req.body || {};
  if (!username || !password || String(password).length < 6) throw bad('Username and a password of at least 6 characters are required');
  if (!/^\d{4}$|^\d{6}$/.test(String(pin || ''))) throw bad('PIN must be 4 or 6 digits');
  if (decoyPin) {
    if (String(decoyPin).length !== String(pin).length || !/^\d+$/.test(decoyPin)) throw bad('Decoy PIN must be the same length as your PIN');
    if (decoyPin === pin) throw bad('Decoy PIN must differ from your PIN');
  }
  setSetting('auth.username', String(username).trim());
  setSetting('auth.passwordHash', hashSecret(password));
  setSetting('auth.pinHash', hashSecret(pin));
  setSetting('auth.pinLength', String(pin).length);
  if (decoyPin) setSetting('auth.decoyPinHash', hashSecret(decoyPin));
  if (appName) setSetting('app.name', String(appName).slice(0, 30));
  if (appIcon) setSetting('app.icon', appIcon);
  createSession(req, res);
  res.json({ ok: true });
}));

// ---------- password guessing ----------
// Every place that checks the password goes through one gate:
// - an address (an IPv6 one counts per /64) that got it wrong 5 times waits, doubling up to 15 minutes, and is refused
//   without its guess being checked at all (before, a blocked address only waited a second and the right password
//   still worked, so sending many guesses at once kept going at full speed);
// - one check at a time per address;
// - once 20 wrong passwords came in within 15 minutes from anywhere, the whole server checks at most one password
//   every 10 seconds, so many addresses together can't go fast either. The owner still gets in (it's a slow lane,
//   not a wall), and devices already signed in aren't affected at all.
const loginFails = new Map();
const inFlight = new Set();
const globalFails = { n: 0, since: 0 };
let slowLaneAt = 0;
const globalLimited = () => {
  if (now() - globalFails.since > 15 * 60_000) { globalFails.n = 0; globalFails.since = now(); }
  return globalFails.n >= 20;
};
/** checks a password through the gate: true/false, or throws 429 when this guess may not be checked now */
export async function checkPassword(req, password) {
  const ip = addrKey(clientIp(req));
  const f = loginFails.get(ip);
  if (f && f.until > now()) throw new HttpError(429, `Too many attempts. Try again in ${Math.ceil((f.until - now()) / 1000)}s`, 'rate_limited');
  if (inFlight.has(ip)) throw new HttpError(429, 'One try at a time', 'rate_limited');
  if (globalLimited()) {
    if (now() < slowLaneAt) throw new HttpError(429, 'Too many wrong passwords recently. Try again in a minute.', 'rate_limited');
    slowLaneAt = now() + 10_000;
  }
  inFlight.add(ip);
  let ok;
  try { ok = await verifyAsync(password || '', getSetting('auth.passwordHash')); } finally { inFlight.delete(ip); }
  if (ok) { loginFails.delete(ip); return true; }
  const x = loginFails.get(ip) || { n: 0, until: 0, last: 0 };
  x.n++; x.last = now();
  if (x.n >= 5) x.until = now() + Math.min(15 * 60_000, 30_000 * 2 ** (x.n - 5));
  loginFails.set(ip, x);
  globalFails.n++;
  if (loginFails.size > 10_000) for (const [k, v] of loginFails) if (v.until < now() && now() - v.last > 3600_000) loginFails.delete(k);
  return false;
}
const scryptAsync = (secret, salt) => new Promise((ok, no) => crypto.scrypt(String(secret), salt, 32, { N: 1 << 14, r: 8, p: 1 }, (e, k) => (e ? no(e) : ok(k))));
async function verifyAsync(secret, stored) {
  const [, salt, hash] = String(stored || 'scrypt$AAAA$AAAA').split('$');
  const h = await scryptAsync(secret, Buffer.from(salt, 'base64'));
  const want = Buffer.from(hash, 'base64');
  return want.length === h.length && crypto.timingSafeEqual(h, want);
}
authRouter.post('/login', ah(async (req, res) => {
  const { username, password } = req.body || {};
  // the password hash is always checked, so the time taken doesn't reveal whether the username was right
  const passOk = await checkPassword(req, password);
  const ok = passOk && String(username || '').trim().toLowerCase() === String(getSetting('auth.username') || '').toLowerCase();
  if (!ok) {
    if (db.prepare('SELECT COUNT(*) c FROM breakins WHERE ts > ?').get(now() - 3600_000).c < 200) logBreakin(req, 'password', `user "${String(username || '').slice(0, 40)}"`);
    throw new HttpError(401, 'Incorrect username or password');
  }
  if (encryptionConfigured()) loadKeyWithPassword(password);
  // the password alone never opens a vault: the passcode decides which one (and the decoy stays a decoy)
  createSession(req, res, 'main', false);
  res.json({ ok: true });
}));

authRouter.post('/unlock-key', requireAuth, ah(async (req, res) => {
  if (!(await checkPassword(req, req.body?.password))) {
    logBreakin(req, 'password', 'vault key unlock');
    throw new HttpError(401, 'Incorrect password');
  }
  loadKeyWithPassword(req.body.password);
  res.json({ ok: true });
}));

authRouter.post('/logout', (req, res) => {
  const s = sessionFromRequest(req);
  if (s) db.prepare('DELETE FROM sessions WHERE id = ?').run(s.id);
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

authRouter.post('/signout-all', requireMain, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE id != ?').run(req.session.id);
  res.json({ ok: true });
});

authRouter.post('/lock', requireAuth, (req, res) => {
  db.prepare('UPDATE sessions SET unlocked = 0 WHERE id = ?').run(req.session.id);
  res.json({ ok: true });
});

authRouter.post('/ping', requireUnlocked, (req, res) => res.json({ ok: true, vault: req.session.vault }));

function unlockSession(s, vault) {
  // only the real passcode (or a passkey) clears the wrong-passcode count: if the decoy passcode cleared it, someone
  // who was handed the decoy could guess the real one forever, a few at a time between decoy unlocks
  if (vault === 'main') db.prepare('UPDATE sessions SET unlocked = 1, vault = ?, failed_pins = 0, pin_block_until = 0, last_seen = ? WHERE id = ?').run(vault, now(), s.id);
  else db.prepare('UPDATE sessions SET unlocked = 1, vault = ?, last_seen = ? WHERE id = ?').run(vault, now(), s.id);
  touchCache.delete(s.id);
}

// wrong passcodes are counted for the whole server, not per sign-in: signing in again (with the password, which a
// coercer may have been handed along with the decoy passcode) used to start the count over, so the passcode could be
// guessed 10 at a time. Kept in settings, so a restart doesn't reset it either.
// The count fades a day after the last wrong one, so the owner's occasional typos don't add up for ever.
const pinFails = () => {
  const f = getSetting('auth.pinFails') || { n: 0, until: 0 };
  return f.last && now() - f.last > 24 * 3600_000 && (f.until || 0) < now() ? { n: 0, until: 0 } : f;
};
function pinFailed() {
  const f = pinFails();
  const n = f.n + 1;
  const until = n >= 5 ? now() + Math.min(60 * 60_000, 30_000 * 2 ** Math.min(n - 5, 7)) : 0;
  setSetting('auth.pinFails', { n, until, last: now() });
  return { n, until };
}

authRouter.post('/unlock', requireAuth, ah(async (req, res) => {
  const s = req.session;
  const g = pinFails();
  const blockedUntil = Math.max(s.pin_block_until || 0, g.until || 0);
  if (blockedUntil > now()) throw new HttpError(429, `Try again in ${Math.ceil((blockedUntil - now()) / 1000)}s`, 'pin_blocked');
  const pin = String(req.body?.pin || '');
  // both checks always run, so timing can't tell the decoy passcode from the real one
  const decoy = getSetting('auth.decoyPinHash');
  const isMain = verifySecret(pin, getSetting('auth.pinHash'));
  const isDecoy = verifySecret(pin, decoy || getSetting('auth.pinHash')) && !!decoy;
  if (isMain || isDecoy) {
    if (isMain) setSetting('auth.pinFails', null);
    unlockSession(s, isMain ? 'main' : 'decoy');
    return res.json({ ok: true });
  }
  const global = pinFailed();
  const fails = s.failed_pins + 1;
  logBreakin(req, 'pin', `attempt ${fails}`);
  const max = Number(getSetting('lock.maxFails'));
  if (max > 0 && fails >= max) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(s.id);
    res.clearCookie(COOKIE, { path: '/' });
    throw new HttpError(401, 'Too many incorrect attempts. Sign in with your password.', 'auth');
  }
  const block = fails >= 5 ? Math.min(15 * 60_000, 30_000 * 2 ** (fails - 5)) : 0;
  db.prepare('UPDATE sessions SET failed_pins = ?, pin_block_until = ? WHERE id = ?').run(fails, block ? now() + block : 0, s.id);
  throw new HttpError(401, 'Incorrect passcode', block || global.until ? 'pin_blocked' : 'pin_wrong');
}));

authRouter.post('/password', requireMain, ah(async (req, res) => {
  const { current, next } = req.body || {};
  if (!(await checkPassword(req, current))) throw bad('Current password is incorrect');
  if (!next || String(next).length < 6) throw bad('New password must be at least 6 characters');
  // the library key is wrapped with the password: it has to be open to re-wrap it, or the new password couldn't open the library
  if (encryptionConfigured() && !keyLoaded() && !loadKeyWithPassword(current)) {
    throw bad("The encrypted library can't be opened with the current password, so the password was not changed");
  }
  rewrapKey(next);
  setSetting('auth.passwordHash', hashSecret(next));
  // a new password signs out every other device (someone who had the old one doesn't stay in)
  db.prepare('DELETE FROM sessions WHERE id != ?').run(req.session.id);
  res.json({ ok: true });
}));

authRouter.post('/pin', requireMain, ah(async (req, res) => {
  const { current, pin } = req.body || {};
  if (!verifySecret(current || '', getSetting('auth.pinHash'))) throw bad('Current passcode is incorrect');
  if (!/^\d{4}$|^\d{6}$/.test(String(pin || ''))) throw bad('PIN must be 4 or 6 digits');
  const decoy = getSetting('auth.decoyPinHash');
  if (decoy && verifySecret(pin, decoy)) throw bad('That is your decoy PIN');
  const lengthChanged = String(pin).length !== getSetting('auth.pinLength', 4);
  setSetting('auth.pinHash', hashSecret(pin));
  if (lengthChanged && decoy) setSetting('auth.decoyPinHash', null); // decoy must match length
  setSetting('auth.pinLength', String(pin).length);
  res.json({ ok: true, decoyCleared: lengthChanged && !!decoy });
}));

authRouter.post('/decoy', requireMain, ah(async (req, res) => {
  const { pin } = req.body || {};
  if (!pin) { setSetting('auth.decoyPinHash', null); return res.json({ ok: true }); }
  if (String(pin).length !== getSetting('auth.pinLength', 4) || !/^\d+$/.test(pin)) throw bad(`Decoy PIN must be ${getSetting('auth.pinLength', 4)} digits`);
  if (verifySecret(pin, getSetting('auth.pinHash'))) throw bad('Decoy PIN must differ from your real PIN');
  setSetting('auth.decoyPinHash', hashSecret(pin));
  res.json({ ok: true });
}));

authRouter.get('/security', requireMain, (req, res) => {
  res.json({
    hasDecoy: !!getSetting('auth.decoyPinHash'),
    username: getSetting('auth.username'),
    credentials: db.prepare('SELECT id, name, created FROM credentials ORDER BY created DESC').all(),
    sessions: db.prepare('SELECT id, created, last_seen, ip, ua FROM sessions ORDER BY last_seen DESC').all()
      .map((x) => ({ ...x, id: undefined, ref: sha256(`ref:${x.id}`).slice(0, 16), current: x.id === req.session.id })),
  });
});

authRouter.get('/breakins', requireMain, (req, res) => {
  res.json(db.prepare('SELECT * FROM breakins ORDER BY ts DESC LIMIT 300').all());
});
authRouter.delete('/breakins', requireMain, (req, res) => { db.prepare('DELETE FROM breakins').run(); res.json({ ok: true }); });

// --- WebAuthn (Touch ID / Face ID via passkeys) ---
authRouter.post('/webauthn/register-options', requireMain, ah(async (req, res) => {
  const { rpID } = rp(req);
  const existing = db.prepare('SELECT id, transports FROM credentials').all();
  const opts = await generateRegistrationOptions({
    rpName: getSetting('app.name'),
    rpID,
    userName: getSetting('auth.username'),
    userID: new TextEncoder().encode('stash-owner'),
    attestationType: 'none',
    excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
  });
  db.prepare('UPDATE sessions SET challenge = ? WHERE id = ?').run(opts.challenge, req.session.id);
  res.json(opts);
}));

authRouter.post('/webauthn/register-verify', requireMain, ah(async (req, res) => {
  const { origin, rpID } = rp(req);
  const v = await verifyRegistrationResponse({
    response: req.body.response, expectedChallenge: req.session.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
  });
  if (!v.verified) throw bad('Could not verify biometric registration');
  const c = v.registrationInfo.credential;
  db.prepare('INSERT OR REPLACE INTO credentials (id, public_key, counter, transports, name, created) VALUES (?,?,?,?,?,?)')
    .run(c.id, Buffer.from(c.publicKey), c.counter, JSON.stringify(c.transports || []), String(req.body.name || 'iPhone').slice(0, 60), now());
  res.json({ ok: true });
}));

authRouter.delete('/webauthn/:id', requireMain, (req, res) => {
  db.prepare('DELETE FROM credentials WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

authRouter.post('/webauthn/auth-options', requireAuth, ah(async (req, res) => {
  const { rpID } = rp(req);
  const creds = db.prepare('SELECT id, transports FROM credentials').all();
  if (!creds.length) throw bad('No biometric set up');
  const opts = await generateAuthenticationOptions({
    rpID, userVerification: 'required',
    allowCredentials: creds.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
  });
  db.prepare('UPDATE sessions SET challenge = ? WHERE id = ?').run(opts.challenge, req.session.id);
  res.json(opts);
}));

authRouter.post('/webauthn/auth-verify', requireAuth, ah(async (req, res) => {
  const { origin, rpID } = rp(req);
  const r = req.body.response;
  // a challenge is good for one try, whatever the outcome
  const challenge = req.session.challenge;
  db.prepare('UPDATE sessions SET challenge = NULL WHERE id = ?').run(req.session.id);
  const cred = db.prepare('SELECT * FROM credentials WHERE id = ?').get(r?.id);
  if (!cred) { logBreakin(req, 'biometric', 'unknown credential'); throw bad('Unknown credential'); }
  if (!challenge) throw bad('Biometric verification failed');
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response: r, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      credential: { id: cred.id, publicKey: new Uint8Array(cred.public_key), counter: cred.counter, transports: JSON.parse(cred.transports || '[]') },
    });
  } catch (e) { logBreakin(req, 'biometric', e.message); throw bad('Biometric verification failed'); }
  if (!v.verified) { logBreakin(req, 'biometric', 'not verified'); throw bad('Biometric verification failed'); }
  db.prepare('UPDATE credentials SET counter = ? WHERE id = ?').run(v.authenticationInfo.newCounter, cred.id);
  setSetting('auth.pinFails', null);
  unlockSession(req.session, 'main');
  res.json({ ok: true });
}));
