import { html, render, useEffect, useState, useStore, app, api, get, post, bus, ls } from './lib.js';
import { OverlayHost, toast, promptBox, toastErr } from './ui.js';
import { SetupScreen, LoginScreen, LockScreen, SecureBrowser, isSecureStep } from './auth.js';
import { Shell } from './shell.js';
import { UploadHud, installDropZone } from './upload.js';
import { initE2E, lockE2E } from './e2e.js';

// the decryption worker for end-to-end iPhone backups (HTTPS only)
initE2E();
// whenever this page locks or signs out, the backup key is forgotten too
app.sub((s) => { if (s.auth && !s.auth.unlocked) lockE2E(); });

// Stash never runs inside a frame
if (window.top !== window.self) { document.documentElement.innerHTML = '<body style="font:16px -apple-system,system-ui,sans-serif;color:#888;text-align:center;padding:40px">This page can\'t be shown here.</body>'; throw new Error('framed'); }

// ---------- theme ----------
const mq = matchMedia('(prefers-color-scheme: dark)');
export function applyTheme(pref = app.get().settings['app.theme'] || app.get().auth?.theme || 'system') {
  const dark = pref === 'dark' || (pref === 'system' && mq.matches);
  const root = document.documentElement;
  root.classList.toggle('theme-dark', dark);
  root.classList.toggle('theme-light', !dark);
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#111217' : '#f6f7f9');
  app.set({ theme: dark ? 'dark' : 'light' });
}
mq.addEventListener?.('change', () => applyTheme());

export async function refreshAuth() {
  try {
    const auth = await get('/api/auth/state');
    app.set({ auth });
    applyTheme(auth.theme);
    if (auth.unlocked) await loadSettings();
    return auth;
  } catch (e) {
    toast('Cannot reach the server', 'err');
    setTimeout(refreshAuth, 4000);
    return null;
  }
}
export async function loadSettings() {
  try { const s = await get('settings'); app.set({ settings: s }); applyTheme(s['app.theme']); } catch { /* locked */ }
}

// ---------- iPhone Duo / standalone viewport ----------
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
export function applyTopInset(v = ls.get('topInset', 'auto')) {
  const r = document.documentElement.style;
  if (v === 'auto') r.removeProperty('--safe-t');
  else r.setProperty('--safe-t', `max(env(safe-area-inset-top), ${Number(v)}px)`);
}
applyTopInset();
export function applyUiSize(v = ls.get('uiSize', 'compact')) {
  const r = document.documentElement.classList;
  r.toggle('ui-standard', v === 'standard'); r.toggle('ui-large', v === 'large');
}
applyUiSize();
// iOS can come back from the Home Screen with a stale, shorter viewport (black bar at the bottom).
// Nudge layout a few times after resuming so it re-measures the screen.
function fixViewport() {
  if (!standalone) return;
  const de = document.documentElement;
  [0, 60, 250, 700].forEach((ms) => setTimeout(() => {
    window.scrollTo(0, 0);
    de.style.minHeight = `${Math.max(window.innerHeight, screen.height * (matchMedia('(orientation: portrait)').matches ? 1 : 0) || window.innerHeight)}px`;
    void de.offsetHeight;
    de.style.minHeight = '';
  }, ms));
}
addEventListener('orientationchange', fixViewport);

// ---------- auto-lock ----------
let hiddenAt = 0;
function lockNow(local = true) {
  const a = app.get().auth;
  if (!a?.unlocked) return;
  bus.emit('lock');
  app.set({ auth: { ...a, unlocked: false } });
  if (local) post('/api/auth/lock').catch(() => {});
}
function onHide() {
  if (!hiddenAt) hiddenAt = Date.now();
  document.documentElement.classList.add('privacy');
  if (Number(app.get().auth?.grace ?? app.get().settings['lock.grace']) === 0) lockNow();
}
async function onShow() {
  fixViewport();
  const grace = Number(app.get().settings['lock.grace'] ?? app.get().auth?.grace ?? 30);
  const away = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;
  if (away && away >= grace * 1000) lockNow();
  document.documentElement.classList.remove('privacy');
  // server may have locked us (or session vanished) while away
  if (app.get().auth?.unlocked) {
    try { await post('/api/auth/ping'); } catch { /* bus events handle it */ }
  }
}
document.addEventListener('visibilitychange', () => (document.hidden ? onHide() : onShow()));
addEventListener('pagehide', onHide);
addEventListener('pageshow', (e) => { if (e.persisted) onShow(); });
setInterval(() => { if (!document.hidden && app.get().auth?.unlocked) post('/api/auth/ping').catch(() => {}); }, 20_000);

bus.on('locked', () => lockNow(false));
bus.on('lock-now', () => lockNow(true));
bus.on('auth-lost', () => { app.set({ auth: { ...(app.get().auth || {}), loggedIn: false, unlocked: false } }); });
let askingKey = false;
bus.on('vault-key', async () => {
  if (askingKey) return; askingKey = true;
  const pw = await promptBox('Unlock Encrypted Vault', { message: 'The server restarted. Enter your password to unlock your encrypted media.', type: 'password', ok: 'Unlock', autocapitalize: 'off' });
  askingKey = false;
  if (!pw) return;
  // reload like the iPhone-backup unlock does: the locked placeholder thumbnails keep their addresses, so they'd stay cached
  try { await post('/api/auth/unlock-key', { password: pw }); toast('Vault unlocked', 'ok'); app.set({ auth: { ...app.get().auth, encryptionLocked: false } }); setTimeout(() => location.reload(), 600); } catch (e) { toastErr(e); }
});
bus.on('auth-refresh', () => { if (app.get().auth?.unlocked) refreshAuth(); });

// ---------- live updates from the server (imports finishing anywhere) ----------
let es = null;
function liveUpdates(on) {
  if (on && !es) {
    es = new EventSource('/api/events');
    es.addEventListener('media', () => { bus.emit('media-changed'); bus.emit('collections-changed'); });
  } else if (!on && es) { es.close(); es = null; }
}
app.sub((s) => liveUpdates(!!s.auth?.unlocked));
// after a server restart its encryption key is locked until you sign in: ask right away (thumbnails can't ask by themselves)
let askedKey = false;
app.sub((s) => { if (s.auth?.unlocked && s.auth?.encryptionLocked && !askedKey) { askedKey = true; bus.emit('vault-key'); } });

// ---------- root ----------
function Root() {
  const auth = useStore(app, (s) => s.auth);
  const [secureStep, setSecureStep] = useState(isSecureStep);
  const [mounted, setMounted] = useState(false); // never render the library before the first unlock
  useEffect(() => { refreshAuth(); installDropZone(); }, []);
  useEffect(() => { if (auth?.unlocked) setMounted(true); if (auth && !auth.loggedIn) setMounted(false); }, [auth?.unlocked, auth?.loggedIn]);
  if (!auth) return html`<div class="boot" />`;
  if (!auth.setup) return html`<${SetupScreen} />`;
  if (!auth.loggedIn) return html`<${LoginScreen} />`;
  // arrived on https:// from "Switch to HTTPS": finish with the Require HTTPS step
  if (secureStep && auth.unlocked && auth.vault === 'main') {
    return html`<div class="auth"><${SecureBrowser} onDone=${() => { history.replaceState(null, '', location.pathname + location.search); setSecureStep(false); }} /></div>`;
  }
  return html`
    ${mounted && auth.vault && html`<${Shell} key=${auth.vault} vault=${auth.vault} />`}
    ${!auth.unlocked && html`<${LockScreen} />`}
    ${auth.unlocked && html`<${UploadHud} />`}`;
}

render(html`<${Root} /><${OverlayHost} />`, document.getElementById('app'));

// block pinch-zoom of the whole page on iOS (we handle pinch ourselves)
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });
