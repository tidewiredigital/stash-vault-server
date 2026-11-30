import { html, useState, useEffect, useRef, useStore, app, post, get, cls } from './lib.js';
import { Icon } from './icons.js';
import { toast, toastErr, confirmBox } from './ui.js';
import { refreshAuth } from './main.js';

const LETTERS = ['', 'ABC', 'DEF', 'GHI', 'JKL', 'MNO', 'PQRS', 'TUV', 'WXYZ'];

/** iOS-style passcode pad */
export function PinPad({ length = 4, title, message, onComplete, bottomLeft, disabled }) {
  const [pin, setPinState] = useState('');
  const pinRef = useRef('');
  const setPin = (v) => { pinRef.current = typeof v === 'function' ? v(pinRef.current) : v; setPinState(pinRef.current); };
  const [shake, setShake] = useState(false);
  const [msg, setMsg] = useState(message || '');
  const busy = useRef(false);
  useEffect(() => setMsg(message || ''), [message]);
  const press = async (d) => {
    if (busy.current || disabled) return;
    if (pinRef.current.length >= length) return;
    const next = (pinRef.current + d).slice(0, length);
    setPin(next);
    if (next.length === length) {
      busy.current = true;
      const res = await onComplete(next);
      busy.current = false;
      if (res !== true) {
        setShake(true); setTimeout(() => { setShake(false); setPin(''); }, 450);
        if (typeof res === 'string') setMsg(res);
      }
    }
  };
  useEffect(() => {
    const onKey = (e) => {
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') setPin((p) => p.slice(0, -1));
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });
  return html`
    <div class="lk-title">${title}</div>
    <div class=${cls('dots', shake && 'shake')}>${Array.from({ length }, (_, i) => html`<i class=${i < pin.length ? 'on' : ''} />`)}</div>
    <div class="msg">${msg}</div>
    <div class="keypad">
      ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => html`<button class="key" onClick=${() => press(String(n))}><b>${n}</b><small>${LETTERS[n - 1]}</small></button>`)}
      <span />
      <button class="key" onClick=${() => press('0')}><b>0</b><small>+</small></button>
      <span />
    </div>
    <div class="lk-bottom">
      <span>${bottomLeft}</span>
      <button style=${pin ? '' : 'visibility:hidden'} onClick=${() => setPin((p) => p.slice(0, -1))}>Delete</button>
    </div>`;
}

// ---------- WebAuthn helpers ----------
export const biometricsUsable = () => window.isSecureContext && !!window.PublicKeyCredential && !!window.SimpleWebAuthnBrowser;
export async function biometricUnlock() {
  const opts = await post('/api/auth/webauthn/auth-options');
  const resp = await window.SimpleWebAuthnBrowser.startAuthentication({ optionsJSON: opts });
  await post('/api/auth/webauthn/auth-verify', { response: resp });
}
export async function biometricRegister(name) {
  const opts = await post('/api/auth/webauthn/register-options');
  const resp = await window.SimpleWebAuthnBrowser.startRegistration({ optionsJSON: opts });
  await post('/api/auth/webauthn/register-verify', { response: resp, name });
}

// ---------- lock screen ----------
export function LockScreen() {
  const auth = useStore(app, (s) => s.auth);
  const canBio = auth.biometric && auth.secure && biometricsUsable();
  const [message, setMessage] = useState('');
  const [blocked, setBlocked] = useState(auth.pinBlockedFor || 0);
  const tried = useRef(false);

  const tryBio = async (auto) => {
    try { await biometricUnlock(); await refreshAuth(); }
    catch (e) { if (!auto && e?.name !== 'NotAllowedError') setMessage(e.message || 'Touch ID failed'); else if (!auto) setMessage('Enter your passcode'); }
  };
  useEffect(() => { if (canBio && !tried.current) { tried.current = true; tryBio(true); } }, []);
  useEffect(() => {
    if (!blocked) return;
    const t = setInterval(() => setBlocked((b) => Math.max(0, b - 1000)), 1000);
    return () => clearInterval(t);
  }, [blocked > 0]);

  const submit = async (pin) => {
    try {
      await post('/api/auth/unlock', { pin });
      await refreshAuth();
      return true;
    } catch (e) {
      if (e.code === 'pin_blocked') { setBlocked(30_000); return 'Too many attempts'; }
      if (e.code === 'auth') { await refreshAuth(); return false; }
      return e.status === 401 ? '' : e.message;
    }
  };
  const signOut = async () => {
    if (!await confirmBox('Sign Out?', 'You will need your username and password to sign back in.', 'Sign Out', true)) return;
    await post('/api/auth/logout').catch(() => {});
    await refreshAuth();
  };
  return html`<div class="lock">
    ${canBio && html`<button class="bio-btn" onClick=${() => tryBio(false)}><span class="ring"><${Icon} n="fingerprint" /></span>Unlock with Touch ID</button>`}
    <${PinPad} length=${auth.pinLength} title=${blocked ? `Try again in ${Math.ceil(blocked / 1000)}s` : 'Enter Passcode'} message=${message}
      onComplete=${submit} disabled=${blocked > 0} bottomLeft=${html`<button onClick=${signOut}>Sign Out</button>`} />
  </div>`;
}

// ---------- login ----------
export function LoginScreen() {
  const auth = useStore(app, (s) => s.auth);
  const [u, setU] = useState(''); const [p, setP] = useState('');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e?.preventDefault(); setBusy(true); setErr('');
    try { await post('/api/auth/login', { username: u, password: p }); await refreshAuth(); }
    catch (x) { setErr(x.message); } finally { setBusy(false); }
  };
  return html`<div class="auth">
    <img class="appicon" src="/apple-touch-icon.png?v=${encodeURIComponent(auth.appIcon)}" alt="" />
    <h1>${auth.appName}</h1>
    <p class="lead">Sign in to continue</p>
    <form class="form" onSubmit=${submit}>
      <div class="list">
        <div class="row"><input class="rinput left" placeholder="Username" autocomplete="username" autocapitalize="off" value=${u} onInput=${(e) => setU(e.target.value)} /></div>
        <div class="row"><input class="rinput left" type="password" placeholder="Password" autocomplete="current-password" value=${p} onInput=${(e) => setP(e.target.value)} /></div>
      </div>
      <div class="err">${err}</div>
      <button class="big-btn" disabled=${busy || !u || !p}>${busy ? 'Signing In…' : 'Sign In'}</button>
    </form>
  </div>`;
}

// ---------- first-run setup ----------
export function SetupScreen() {
  const [step, setStep] = useState('welcome');
  const [data, setData] = useState({ username: '', password: '', password2: '', pinLength: 6, pin: '', decoyPin: '', appName: 'Photos', appIcon: 'flower' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const icons = ['flower', 'stash', 'calculator', 'notes', 'weather', 'files', 'clock', 'compass', 'settings'];
  const set = (k, v) => setData((d) => ({ ...d, [k]: v }));

  const finish = async (d) => {
    setBusy(true);
    try {
      await post('/api/auth/setup', { username: d.username, password: d.password, pin: d.pin, decoyPin: d.decoyPin || undefined, appName: d.appName, appIcon: d.appIcon });
      toast('All set', 'ok');
      await refreshAuth();
    } catch (e) { toastErr(e); setStep('account'); } finally { setBusy(false); }
  };

  if (step === 'pin' || step === 'pin2' || step === 'decoy' || step === 'decoy2') {
    const titles = { pin: 'Create a Passcode', pin2: 'Confirm Passcode', decoy: 'Create Decoy Passcode', decoy2: 'Confirm Decoy Passcode' };
    const messages = {
      pin: `Enter a ${data.pinLength}-digit passcode`,
      decoy: 'A decoy passcode opens a separate, harmless library.',
    };
    return html`<div class="lock">
      <${PinPad} key=${step} length=${data.pinLength} title=${titles[step]} message=${err || messages[step] || ''}
        bottomLeft=${step === 'pin' ? html`<button onClick=${() => { set('pinLength', data.pinLength === 6 ? 4 : 6); setErr(''); }}>Use ${data.pinLength === 6 ? '4' : '6'} digits</button>`
          : step === 'decoy' ? html`<button onClick=${() => { set('decoyPin', ''); setErr(''); setStep('disguise'); }}>Skip</button>` : html`<button onClick=${() => { setErr(''); setStep(step === 'pin2' ? 'pin' : 'decoy'); }}>Back</button>`}
        onComplete=${async (v) => {
          if (step === 'pin') { set('pin', v); setErr(''); setStep('pin2'); return true; }
          if (step === 'pin2') { if (v !== data.pin) { setErr('Passcodes did not match. Try again.'); setStep('pin'); return 'Passcodes did not match'; } setErr(''); setStep('decoy'); return true; }
          if (step === 'decoy') { if (v === data.pin) return 'Must differ from your real passcode'; set('decoyPin', v); setErr(''); setStep('decoy2'); return true; }
          if (step === 'decoy2') { if (v !== data.decoyPin) { setStep('decoy'); setErr('Did not match. Try again.'); return false; } setErr(''); setStep('disguise'); return true; }
          return true;
        }} />
    </div>`;
  }

  return html`<div class="auth">
    ${step === 'welcome' && html`
      <img class="appicon" src="/apple-touch-icon.png" alt="" />
      <h1>Welcome</h1>
      <p class="lead">Your private photo and video vault. Let's create your account, passcode, and how the app looks on your Home Screen.</p>
      <div class="form"><button class="big-btn" onClick=${() => setStep('account')}>Continue</button></div>`}
    ${step === 'account' && html`
      <h1>Create Account</h1>
      <p class="lead">Your password signs you in on a new device. Day to day you'll use your passcode or Touch ID.</p>
      <form class="form" onSubmit=${(e) => {
        e.preventDefault();
        if (data.password.length < 6) return setErr('Password must be at least 6 characters');
        if (data.password !== data.password2) return setErr('Passwords do not match');
        setErr(''); setStep('pin');
      }}>
        <div class="list">
          <div class="row"><input class="rinput left" placeholder="Username" autocapitalize="off" autocomplete="username" value=${data.username} onInput=${(e) => set('username', e.target.value)} /></div>
          <div class="row"><input class="rinput left" type="password" placeholder="Password" autocomplete="new-password" value=${data.password} onInput=${(e) => set('password', e.target.value)} /></div>
          <div class="row"><input class="rinput left" type="password" placeholder="Confirm Password" autocomplete="new-password" value=${data.password2} onInput=${(e) => set('password2', e.target.value)} /></div>
        </div>
        <div class="err">${err}</div>
        <button class="big-btn" disabled=${!data.username || !data.password}>Next</button>
      </form>`}
    ${step === 'disguise' && html`
      <h1>Home Screen</h1>
      <p class="lead">Choose the name and icon shown when you add this app to your Home Screen. You can change it later in Settings.</p>
      <div class="form">
        <div class="list"><div class="row"><span class="rmain">Name</span><input class="rinput" value=${data.appName} maxlength="30" onInput=${(e) => set('appName', e.target.value)} /></div></div>
        <div class="list" style="padding-top:12px"><div class="icon-grid">
          ${icons.map((k) => html`<button class=${data.appIcon === k ? 'on' : ''} onClick=${() => set('appIcon', k)}><img src=${`/icon-preview/${k}`} alt="" /></button>`)}
        </div></div>
        <button class="big-btn" disabled=${busy} onClick=${() => finish(data)}>${busy ? 'Setting Up…' : 'Finish'}</button>
      </div>`}
  </div>`;
}
