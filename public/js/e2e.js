// Unlock iPhone backups in this browser: the recovery key opens the backup key (wrapped on the server), which is
// handed to the decryption worker (/sw.js). Nothing readable ever goes to the server.
import { createStore, get } from './lib.js';

const SKEY = 'stash.e2e';
export const e2e = createStore({
  supported: window.isSecureContext && !!window.crypto?.subtle && 'serviceWorker' in navigator,
  unlocked: false,
  ready: false,
});
let raw = null;   // the backup key (32 bytes), this tab only

const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const utf8 = (s) => new TextEncoder().encode(s);

function send() {
  if (!raw) return;
  const msg = { type: 'key', raw: raw.slice().buffer };
  navigator.serviceWorker.controller?.postMessage(msg);
  navigator.serviceWorker.ready.then((r) => r.active?.postMessage({ type: 'key', raw: raw.slice().buffer }));
}

export async function initE2E() {
  if (!e2e.get().supported) return;
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    navigator.serviceWorker.addEventListener('message', (ev) => { if (ev.data?.type === 'need-key') send(); });
    const saved = sessionStorage.getItem(SKEY);
    if (saved) { raw = unb64(saved); e2e.set({ unlocked: true }); }
    await navigator.serviceWorker.ready;
    send();
    e2e.set({ ready: true });
  } catch (e) { console.warn('decryption worker', e); }
}

// Crockford base32 → 20 bytes (same as the app)
function parseCode(code) {
  const alpha = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let bits = 0; let value = 0; const out = [];
  for (let ch of String(code).toUpperCase()) {
    if (ch === '-' || ch === ' ') continue;
    if (ch === 'O') ch = '0'; if (ch === 'I' || ch === 'L') ch = '1';
    const v = alpha.indexOf(ch); if (v < 0) return null;
    value = (value << 5) | v; bits += 5;
    if (bits >= 8) { out.push((value >> (bits - 8)) & 255); bits -= 8; }
  }
  return out.length === 20 ? new Uint8Array(out) : null;
}

export async function unlockE2E(code) {
  if (!e2e.get().supported) throw new Error('Open this page with https:// to unlock backups');
  const j = await get('sync/key');
  if (!j?.wrapped) throw new Error('This server has no end-to-end backups yet');
  const bytes = parseCode(code);
  if (!bytes) throw new Error("That doesn't look like a recovery key");
  const ikm = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
  const wk = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: utf8('stash-recovery'), info: utf8('backup-key-v1') },
    ikm, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const w = unb64(j.wrapped);
  let k;
  try { k = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: w.slice(0, 12) }, wk, w.slice(12))); }
  catch { throw new Error("That recovery key doesn't match this server's backups"); }
  raw = k;
  sessionStorage.setItem(SKEY, b64(k));
  send();
  e2e.set({ unlocked: true });
}

export function lockE2E() {
  raw = null;
  sessionStorage.removeItem(SKEY);
  navigator.serviceWorker?.controller?.postMessage({ type: 'lock' });
  e2e.set({ unlocked: false });
}
