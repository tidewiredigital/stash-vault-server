import { html, useState, useEffect, useStore, app, get, post, put, patch, del, bus, cls, fmtSize, fmtAgo, ls } from './lib.js';
import { Icon } from './icons.js';
import { GBtn, NavBar, menu, toast, toastErr, confirmBox, promptBox, alertBox, Spinner, List, Row, Toggle, Seg } from './ui.js';
import { usePane } from './ctx.js';
import { biometricRegister, biometricsUsable } from './auth.js';
import { refreshAuth, loadSettings, applyTheme, applyTopInset, applyUiSize } from './main.js';
import { lockApp } from './common.js';
import { ext, contributions } from './ext.js';

export const useSettings = () => {
  const s = useStore(app, (x) => x.settings);
  const set = async (k, v) => {
    app.set({ settings: { ...app.get().settings, [k]: v } });
    if (k === 'app.theme') applyTheme(v);
    try { await patch('settings', { [k]: v }); } catch (e) { toastErr(e); loadSettings(); }
  };
  return [s, set];
};

const pick = (anchor, value, options, onPick) => menu(anchor, options.map(([v, l]) => ({ label: l, checked: v === value, onClick: () => onPick(v) })));
const labelOf = (options, v) => options.find((o) => o[0] === v)?.[1] ?? v;

function Choice({ label, value, options, onChange, sub }) {
  return html`<${Row} label=${label} sub=${sub} value=${labelOf(options, value)} chevron onClick=${(e) => pick(e.currentTarget, value, options, onChange)} />`;
}
export function Switch({ label, sub, k, s, set, invert }) {
  const on = invert ? !s[k] : !!s[k];
  return html`<div class="row"><span class="rmain"><div class="rlabel">${label}</div>${sub && html`<div class="rsub">${sub}</div>`}</span><${Toggle} label=${label} on=${on} onChange=${(v) => set(k, invert ? !v : v)} /></div>`;
}
export function TextSetting({ label, k, s, set, type = 'text', placeholder, mono }) {
  const [v, setV] = useState(s[k] ?? '');
  useEffect(() => setV(s[k] ?? ''), [s[k]]);
  return html`<div class="row"><span class="rmain" style="flex:none;width:118px">${label}</span>
    <input class=${cls('rinput left', mono && 'mono')} type=${type} value=${v} placeholder=${placeholder} autocapitalize="off" autocorrect="off" spellcheck="false"
      onFocus=${(e) => { if (/^•+$/.test(e.target.value)) setV(''); }}
      onInput=${(e) => setV(e.target.value)} onBlur=${() => { if (String(v) !== String(s[k] ?? '') && !(/^•+$/.test(String(s[k])) && !v)) set(k, type === 'number' ? Number(v) : v); }} /></div>`;
}

const TITLES = {
  security: 'Passcode & Security', biometric: 'Passkeys', appearance: 'Appearance', split: 'Split View', library: 'Library',
  playback: 'Video Playback', encryption: 'Encryption at Rest', import: 'Import Folder',
  storage: 'Storage', breakins: 'Break-in Attempts', about: 'About', quarantine: 'Quarantine',
};

export function SettingsView({ route, isRoot }) {
  const nav = usePane();
  const extList = useStore(ext, (x) => x.list);
  const section = route.section;
  const extSection = section && extList.reduce((f, e) => f || e.settingsSections?.[section], null);
  const Body = extSection?.Body || SECTIONS[section || 'root'];
  const title = section ? (extSection?.title || TITLES[section]) : 'Settings';
  return html`<div class="view">
    <div class="scroller pad narrowcol settings" tabindex="-1">${Body ? html`<${Body} nav=${nav} />` : html`<div class="empty">This setting isn't available.</div>`}</div>
    <div class="topfade" />
    <${NavBar} back=${!isRoot} onBack=${nav.pop} title=${title} />
  </div>`;
}

const go = (nav, section) => nav.push({ v: 'settings', section });

function Root({ nav }) {
  const auth = useStore(app, (s) => s.auth);
  const settings = useStore(app, (s) => s.settings);
  const extRows = contributions(useStore(ext, (x) => x.list), 'settingsRows');
  const main = auth.vault === 'main';
  return html`
    <div class="list settings-id">
      <img src=${`/apple-touch-icon.png?v=${encodeURIComponent(settings['app.icon'] || '')}`} alt="" />
      <div><div class="id-name">${settings['app.name'] || auth.appName}</div><div class="small muted">Stash Server · version ${auth.version}</div></div>
    </div>
    ${main && html`<${List} head="Security">
      <${Row} icon="lock" color="#6175e8" label="Passcode & Password" onClick=${() => go(nav, 'security')} />
      <${Row} icon="fingerprint" color="#6175e8" label="Passkeys" sub="Touch ID & Face ID" onClick=${() => go(nav, 'biometric')} />
      <${Row} icon="shield" color="#30b0c7" label="Encryption at Rest" onClick=${() => go(nav, 'encryption')} />
      <${Row} icon="desktop" color="#30b0c7" label="Devices & Security Check" onClick=${() => nav.push({ v: 'security' })} />
      <${Row} icon="warn" color="#e8875f" label="Break-in Attempts" onClick=${() => go(nav, 'breakins')} />
      <${Row} icon="warn" color="#e8875f" label="Quarantine" sub="Blocked programs & scripts" onClick=${() => go(nav, 'quarantine')} />
    <//>`}
    <${List} head="App">
      <${Row} icon="sun" color="#8a7cf0" label="Appearance & Home Screen" onClick=${() => go(nav, 'appearance')} />
      <${Row} icon="split" color="#8a7cf0" label="Split View" onClick=${() => go(nav, 'split')} />
      ${main && html`<${Row} icon="photo" color="#d9669a" label="Library" onClick=${() => go(nav, 'library')} />
      <${Row} icon="film" color="#d9669a" label="Video Playback" onClick=${() => go(nav, 'playback')} />`}
    <//>
    ${main && html`<${List} head="Server">
      <${Row} icon="import" color="#e0a24a" label="Import Folder" onClick=${() => go(nav, 'import')} />
      <${Row} icon="storage" color="#7f8597" label="Storage" onClick=${() => go(nav, 'storage')} />
      ${extRows.map((x) => html`<${Row} icon=${x.icon} color=${x.color} label=${x.label} sub=${x.sub} onClick=${() => (x.view ? nav.push({ v: x.view }) : go(nav, x.section))} />`)}
    <//>`}
    <${List}>
      <${Row} icon="lock" color="#1c1c1e" label="Lock Now" onClick=${lockApp} />
      <${Row} label="Sign Out" danger onClick=${async () => {
        if (!await confirmBox('Sign Out?', 'You will need your username and password to sign in again.', 'Sign Out', true)) return;
        await post('/api/auth/logout'); refreshAuth();
      }} />
    <//>`;
}

async function askPin(title, len) {
  return promptBox(title, { type: 'password', inputmode: 'numeric', placeholder: `${len || ''} digits`.trim(), ok: 'Next', autocapitalize: 'off' });
}

function Security() {
  const [s, set] = useSettings();
  const auth = useStore(app, (x) => x.auth);
  const [sec, setSec] = useState(null);
  const load = () => get('/api/auth/security').then(setSec).catch(toastErr);
  useEffect(load, []);
  const changePin = async () => {
    const cur = await askPin('Enter Current Passcode', auth.pinLength); if (!cur) return;
    const len = await alertBox({ title: 'New Passcode Length', buttons: [{ label: '4 Digits', value: 4 }, { label: '6 Digits', value: 6, style: 'primary' }, { label: 'Cancel', value: 0 }] });
    if (!len) return;
    const pin = await askPin(`New ${len}-Digit Passcode`, len); if (!pin) return;
    const pin2 = await askPin('Confirm New Passcode', len); if (!pin2) return;
    if (pin !== pin2) return toast('Passcodes did not match', 'err');
    if (pin.length !== len || !/^\d+$/.test(pin)) return toast(`Passcode must be ${len} digits`, 'err');
    try { const r = await post('/api/auth/pin', { current: cur, pin }); toast(r.decoyCleared ? 'Passcode changed. Decoy passcode removed (length changed).' : 'Passcode changed', 'ok', 4000); refreshAuth(); load(); } catch (e) { toastErr(e); }
  };
  const decoy = async () => {
    if (sec?.hasDecoy) {
      const c = await alertBox({ title: 'Decoy Passcode', message: 'Entering the decoy passcode on the lock screen opens a separate library with its own albums.', buttons: [{ label: 'Change', value: 'change', style: 'primary' }, { label: 'Remove', value: 'remove', style: 'danger' }, { label: 'Cancel', value: null }] });
      if (c === 'remove') { await post('/api/auth/decoy', { pin: null }); load(); return; }
      if (c !== 'change') return;
    }
    const pin = await askPin(`Decoy Passcode (${auth.pinLength} digits)`, auth.pinLength); if (!pin) return;
    try { await post('/api/auth/decoy', { pin }); toast('Decoy passcode set', 'ok'); load(); } catch (e) { toastErr(e); }
  };
  const changePw = async () => {
    const cur = await promptBox('Current Password', { type: 'password', autocapitalize: 'off' }); if (!cur) return;
    const n = await promptBox('New Password', { type: 'password', message: 'At least 6 characters.', autocapitalize: 'off' }); if (!n) return;
    try { await post('/api/auth/password', { current: cur, next: n }); toast('Password changed', 'ok'); } catch (e) { toastErr(e); }
  };
  const graces = [[0, 'Immediately'], [30, 'After 30 seconds'], [60, 'After 1 minute'], [300, 'After 5 minutes'], [900, 'After 15 minutes']];
  return html`
    <${List} foot="When you leave the app (switch apps, lock your phone, close the tab), it asks for Touch ID or your passcode when you come back.">
      <${Row} label="Change Passcode" onClick=${changePin} />
      <${Choice} label="Require Passcode" value=${s['lock.grace']} options=${graces} onChange=${(v) => set('lock.grace', v)} />
    <//>
    <${List} foot="Wrong passcodes are logged with time, IP and device. After this many, you must sign in with your password.">
      <${Choice} label="Sign Out After" value=${s['lock.maxFails']} options=${[[5, '5 wrong passcodes'], [10, '10 wrong passcodes'], [20, '20 wrong passcodes'], [0, 'Never']]} onChange=${(v) => set('lock.maxFails', v)} />
    <//>
    <${List} foot="A second passcode that opens a separate, harmless library. Nothing in it reveals your real one.">
      <${Row} label="Decoy Passcode" value=${sec ? (sec.hasDecoy ? 'On' : 'Off') : ''} onClick=${decoy} chevron />
    <//>
    <${List}>
      <${Row} label="Username" value=${sec?.username} />
      <${Row} label="Change Password" onClick=${changePw} />
    <//>
    <div class="list-head">Signed-in Devices</div>
    <${List}>
      ${!sec ? html`<${Spinner} />` : sec.sessions.map((x) => html`<${Row} label=${uaName(x.ua)} sub=${`${x.ip} · last active ${fmtAgo(x.last_seen)}`} value=${x.current ? 'This device' : ''} />`)}
      ${sec?.sessions.length > 1 && html`<${Row} label="Sign Out Other Devices" danger onClick=${async () => { if (await confirmBox('Sign out all other devices?', null, 'Sign Out', true)) { await post('/api/auth/signout-all'); load(); } }} />`}
    <//>`;
}
const uaName = (ua = '') => (/iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : /Linux/.test(ua) ? 'Linux' : 'Browser')
  + (/Firefox/.test(ua) ? ' · Firefox' : /Chrome/.test(ua) && !/Edg/.test(ua) ? ' · Chrome' : /Safari/.test(ua) ? ' · Safari' : '');

function Biometric() {
  const auth = useStore(app, (x) => x.auth);
  const [sec, setSec] = useState(null);
  const load = () => get('/api/auth/security').then(setSec);
  useEffect(load, []);
  const usable = auth.secure && biometricsUsable();
  const add = async () => {
    const name = /iPhone/.test(navigator.userAgent) ? 'iPhone' : /iPad/.test(navigator.userAgent) ? 'iPad' : 'This device';
    try { await biometricRegister(name); toast('Touch ID is ready', 'ok'); load(); refreshAuth(); } catch (e) { if (e?.name !== 'NotAllowedError') toastErr(e); }
  };
  return html`
    ${!usable && html`<div class="list" style="padding:16px;font-size:15px;line-height:1.4">
      <b>Needs HTTPS.</b> Browsers only allow Touch ID / Face ID for websites served over HTTPS with a hostname (not a plain IP address).
      You're on <span class="mono">${location.origin}</span>. Once you reach the app through HTTPS with a hostname, come back here to turn it on. Your passcode works everywhere in the meantime.</div>`}
    <${List} foot="When set up, the lock screen asks for Touch ID first and only falls back to your passcode if it fails.">
      ${sec?.credentials.map((c) => html`<div class="row"><span class="rmain"><div class="rlabel">${c.name}</div><div class="rsub">Added ${new Date(c.created).toLocaleDateString()}</div></span>
        <button style="color:var(--red)" onClick=${async () => { if (await confirmBox(`Remove ${c.name}?`, null, 'Remove', true)) { await del(`/api/auth/webauthn/${encodeURIComponent(c.id)}`); load(); refreshAuth(); } }}>Remove</button></div>`)}
      <${Row} label="Add a Passkey on This Device" tint onClick=${usable ? add : null} />
    <//>`;
}

function Appearance() {
  const [s, set] = useSettings();
  const [inset, setInset] = useState(ls.get('topInset', 'auto'));
  const [uiSize, setUiSize] = useState(ls.get('uiSize', 'compact'));
  const [name, setName] = useState(s['app.name'] || '');
  const icons = s.icons || {};
  const upload = () => {
    const i = document.createElement('input'); i.type = 'file'; i.accept = 'image/*';
    i.onchange = async () => {
      const f = i.files[0]; if (!f) return;
      try { await fetch('/api/settings/icon', { method: 'POST', body: f, headers: { 'Content-Type': f.type || 'image/png' } }); await loadSettings(); toast('Icon updated', 'ok'); } catch (e) { toastErr(e); }
    };
    i.click();
  };
  return html`
    <div class="list-head">Theme</div>
    <div class="pad16 theme-pick"><${Seg} value=${s['app.theme'] || 'system'} onChange=${(v) => set('app.theme', v)} options=${[['system', 'Automatic'], ['light', 'Light'], ['dark', 'Dark']]} /></div>
    <${List} foot="The name and icon shown when you Add to Home Screen. After changing them, remove the old Home Screen icon and add it again from Safari's Share menu.">
      <div class="row"><span class="rmain" style="flex:none">Home Screen Name</span><input class="rinput" value=${name} maxlength="30" onInput=${(e) => setName(e.target.value)} onBlur=${() => name && set('app.name', name)} /></div>
    <//>
    <div class="list-head">Icon</div>
    <div class="list" style="padding-top:14px"><div class="icon-grid">
      ${Object.entries(icons).map(([k, l]) => html`<button class=${s['app.icon'] === k ? 'on' : ''} onClick=${() => set('app.icon', k)}><img src=${`/icon-preview/${k}`} alt="" />${l}</button>`)}
      <button class=${s['app.icon'] === 'custom' ? 'on' : ''} onClick=${upload}>${s['app.icon'] === 'custom' ? html`<img src=${`/icon-preview/custom?t=${Date.now()}`} alt="" />` : html`<span style="width:60px;height:60px;border-radius:14px;background:var(--fill2);display:flex;align-items:center;justify-content:center;font-size:24px"><${Icon} n="plus" /></span>`}Custom</button>
    </div></div>
    <${List} foot="Size of the tab bar, toolbars and buttons. Saved per device.">
      <${Choice} label="Controls Size" value=${uiSize} options=${[['compact', 'Compact'], ['standard', 'Standard'], ['large', 'Large']]}
        onChange=${(v) => { setUiSize(v); ls.set('uiSize', v); applyUiSize(v); }} />
    <//>
    <${List} foot="Space kept clear at the top for the clock and Wi-Fi icons when running from the Home Screen. Saved per device — raise it if buttons sit under the status bar on your iPhone Duo.">
      <${Choice} label="Status Bar Spacing" value=${inset} options=${[['auto', 'Automatic'], ['0', 'None'], ['24', 'Small'], ['44', 'Medium'], ['56', 'Large']]}
        onChange=${(v) => { setInset(v); ls.set('topInset', v); applyTopInset(v); }} />
    <//>
    <${List}><${Switch} label="Show Video Durations" k="library.showDurations" s=${s} set=${set} /><//>`;
}

function Split() {
  const [s, set] = useSettings();
  return html`
    <${List} foot="Unfold your iPhone Duo (or use any screen wider than a phone) to get two independent panes. Each pane can show anything — Overview, Library, albums, Activity — and folding back to the outer screen returns to one pane. Drag the divider to resize; drag it to an edge to close a pane; double-tap it to swap.">
      <${Switch} label="Split Automatically on Wide Screens" k="split.auto" s=${s} set=${set} />
      <${Choice} label="Layout" value=${s['split.direction'] || 'auto'} options=${[['auto', 'Automatic'], ['cols', 'Side by Side'], ['rows', 'Top and Bottom']]} onChange=${(v) => set('split.direction', v)} />
    <//>`;
}

function Library() {
  const [s, set] = useSettings();
  return html`
    <${List}>
      <${Choice} label="Sort Library By" value=${s['library.sort']} options=${[['added', 'Date Added'], ['taken', 'Date Taken']]} onChange=${(v) => set('library.sort', v)} />
    <//>
    <${List} foot="Removes location data from photos and videos as they're imported. Files outside your library are never modified.">
      <${Switch} label="Remove Location on Import" k="library.stripGps" s=${s} set=${set} />
    <//>
    <${List} foot="Exact duplicates are detected by file hash and skipped on import; the existing item gets the new album/people/tags instead.">
      <${Switch} label="Skip Exact Duplicates" k="library.skipDuplicates" s=${s} set=${set} />
      <${Choice} label="Similar-Image Sensitivity" value=${s['library.dupThreshold']} options=${[[3, 'Strict'], [6, 'Normal'], [7, 'Loose']]} onChange=${(v) => set('library.dupThreshold', v)} />
      <${Switch} label="Pair Live Photos" sub="Match a photo with its short video by name or Apple ID" k="library.livePairing" s=${s} set=${set} />
    <//>
    <${List}>
      <${Choice} label="Recently Deleted" value=${s['library.trashDays']} options=${[[7, 'Keep 7 days'], [30, 'Keep 30 days'], [90, 'Keep 90 days'], [3650, 'Keep until emptied']]} onChange=${(v) => set('library.trashDays', v)} />
    <//>`;
}

function Playback() {
  const [s, set] = useSettings();
  const [sys, setSys] = useState(null);
  useEffect(() => { get('system').then(setSys).catch(() => {}); }, []);
  const hw = sys?.hw;
  return html`
    <${List} foot=${s['playback.strategy'] === 'convert'
      ? 'Videos iPhone can\'t play (MKV, AVI, WMV, 10-bit, VP9…) are converted to MP4 right after import. Uses extra disk space, but they open instantly.'
      : 'Incompatible videos are converted on the fly while you watch, with a short delay when starting or seeking. MKVs with iPhone-friendly codecs are repackaged once in the background.'}>
      <${Choice} label="Incompatible Videos" value=${s['playback.strategy']} options=${[['live', 'Convert While Playing'], ['convert', 'Convert on Import']]} onChange=${(v) => set('playback.strategy', v)} />
    <//>
    <${List} foot=${hw ? (hw.vaapi ? 'Intel Quick Sync (VAAPI) is working.' : hw.device ? `A GPU device is present but the test failed: ${hw.error || 'unknown error'}` : 'No /dev/dri device in the container — add it to the container to use your Intel iGPU.') : ''}>
      <${Choice} label="Hardware Acceleration" value=${s['playback.hwaccel']} options=${[['auto', 'Intel Quick Sync (Auto)'], ['off', 'Off (CPU)']]} onChange=${(v) => set('playback.hwaccel', v)} />
      <${Row} label="GPU Status" value=${hw ? (hw.vaapi ? 'Working' : 'Unavailable') : '…'} />
      <${Choice} label="Max Conversion Quality" value=${s['playback.maxHeight']} options=${[[0, 'Original'], [2160, '4K'], [1440, '1440p'], [1080, '1080p'], [720, '720p']]} onChange=${(v) => set('playback.maxHeight', v)} />
      <${Switch} label="Play AV1 Directly" sub="Only for iPhone 15 Pro and newer" k="playback.av1Direct" s=${s} set=${set} />
    <//>
    <${List}>
      <${Row} label="Convert All Incompatible Videos Now" tint onClick=${async () => { const r = await post('system/convert-all'); toast(`${r.count} queued — see Activity`, 'ok'); }} />
      <${Row} label="Clear Streaming Cache" tint onClick=${async () => { await post('system/clear-cache'); toast('Cleared', 'ok'); }} />
    <//>`;
}

function Encryption() {
  const [st, setSt] = useState(null);
  const load = () => get('settings/encryption').then(setSt).catch(toastErr);
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, []);
  const toggle = async (enable) => {
    const ok = await confirmBox(enable ? 'Encrypt Library?' : 'Decrypt Library?', enable
      ? 'Every original, thumbnail and converted copy will be encrypted with AES-256 using a key protected by your password. After the server restarts you will need to enter your password once before media can be viewed. If you forget your password, the media cannot be recovered.'
      : 'All media will be stored unencrypted again.', enable ? 'Continue' : 'Decrypt', enable);
    if (!ok) return;
    const pw = await promptBox('Enter Your Password', { type: 'password', autocapitalize: 'off', ok: enable ? 'Encrypt' : 'Decrypt' });
    if (!pw) return;
    try { const r = await post('settings/encryption', { enable, password: pw }); toast(`${enable ? 'Encrypting' : 'Decrypting'} ${r.count} items in the background`, 'ok'); load(); } catch (e) { toastErr(e); }
  };
  return html`<${List} foot="Plain storage is fastest. Encryption protects your media even from someone with access to the Unraid share. Playback and seeking stay supported.">
    <${Row} label="Status" value=${!st ? '…' : st.running ? 'Working…' : st.enabled ? 'Encrypted' : 'Not encrypted'} />
    ${st && html`<${Row} label="Encrypted Items" value=${`${st.enc || 0} of ${st.total || 0}`} />`}
    ${st && !st.running && html`<${Row} label=${st.enabled ? 'Turn Off Encryption' : 'Turn On Encryption'} tint=${!st.enabled} danger=${st.enabled} onClick=${() => toggle(!st.enabled)} />`}
  <//>`;
}

function ImportFolder() {
  const [s, set] = useSettings();
  const [st, setSt] = useState(null);
  const load = () => get('import/folder').then(setSt).catch(toastErr);
  useEffect(load, []);
  return html`
    <${List} foot="Copy files into this folder on your server (from your desktop over SMB, for example), then import them here. Sub-folders become albums.">
      <${Row} label="Folder" value=${st?.path} />
      <${Row} label="Waiting" value=${st ? `${st.count} files · ${fmtSize(st.bytes)}` : '…'} />
      <${Switch} label="Sub-folders Become Albums" k="import.folderAlbums" s=${s} set=${set} />
      <${Switch} label="Delete Files After Import" k="import.deleteAfter" s=${s} set=${set} />
      <${Row} label="Import Now" tint onClick=${st?.count ? async () => { try { await post('import/folder/run', {}); toast('Importing — see Activity', 'ok'); } catch (e) { toastErr(e); } } : null} />
    <//>`;
}

function Storage() {
  const [st, setSt] = useState(null); const [sys, setSys] = useState(null);
  useEffect(() => { get('stats').then(setSt); get('system').then(setSys).catch(() => {}); }, []);
  return html`
    <${WhereStored} />
    <${List}>
      <${Row} label="Photos" value=${st?.photos ?? '…'} />
      <${Row} label="Videos" value=${st?.videos ?? '…'} />
      <${Row} label="GIFs" value=${st?.gifs ?? '…'} />
      <${Row} label="Library Size" value=${st ? fmtSize(st.bytes || 0) : '…'} />
      <${Row} label="Converted Copies" value=${st?.copies ?? '…'} />
      <${Row} label="Recently Deleted" value=${st ? `${st.trash} · ${fmtSize(st.trashBytes)}` : '…'} />
    <//>
    ${sys && html`<${List}>
      <${Row} label="Disk Free" value=${sys.disk ? `${fmtSize(sys.disk.free)} of ${fmtSize(sys.disk.total)}` : '?'} />
      <${Row} label="Streaming Cache" value=${fmtSize(sys.cacheBytes)} />
      <${Row} label="Media Folder" value=${sys.paths.media} />
      <${Row} label="Version" value=${sys.version} />
    <//>`}`;
}

const PLACE = { appdata: 'App Data', library: 'Library Folder' };
/** where originals and playable copies live: App Data (/config, usually the cache drive) or the Library folder (/library, on the array) */
function WhereStored() {
  const [d, setD] = useState(null);
  const load = () => get('storage').then(setD).catch(() => {});
  useEffect(() => { load(); const t = setInterval(() => { if (d?.moving) load(); }, 2000); return () => clearInterval(t); }, [!!d?.moving]);
  if (!d) return null;
  const ready = d.library.ready;
  const setNew = async (v) => { try { await put('storage', { newItems: v }); load(); } catch (e) { toastErr(e); } };
  const moveAll = async (to) => {
    const n = to === 'library' ? d.counts.appdata.items : d.counts.library.items;
    if (!n) return toast('Everything is already there', 'ok');
    if (!(await confirmBox(`Move ${n} item${n === 1 ? '' : 's'} to ${PLACE[to]}?`, 'Files are copied first and the old copy is removed only after. You can keep using Stash while it runs.', 'Move'))) return;
    try { await post('storage/move', { to }); toast('Moving… progress shows in Activity', 'ok'); load(); } catch (e) { toastErr(e); }
  };
  return html`
    <${List} head="Where Your Library Is Stored" foot=${ready
      ? `App Data is /config. The Library folder is mapped to ${d.library.path}${d.library.free != null ? ` · ${fmtSize(d.library.free)} free` : ''}. Thumbnails always stay in App Data so browsing stays fast.`
      : 'To keep photos and videos on the array instead of App Data (cache): in Unraid, Docker → Stash → Edit → set "Library folder" (container path /library) to a share like /mnt/user/media/Stash, then Apply.'}>
      <${Choice} label="New Items Go To" value=${d.newItems} options=${[['appdata', 'App Data'], ...(ready ? [['library', 'Library Folder']] : [])]} onChange=${setNew} />
      <${Row} label="In App Data" value=${`${d.counts.appdata.items} · ${fmtSize(d.counts.appdata.bytes)}`} />
      <${Row} label="In Library Folder" value=${ready || d.counts.library.items ? `${d.counts.library.items} · ${fmtSize(d.counts.library.bytes)}` : 'Not set up'} />
      ${d.moving ? html`<${Row} label=${`Moving to ${PLACE[d.moving.to]}…`} value=${`${d.moving.done} of ${d.moving.total}`} />`
        : html`${ready && html`<${Row} label="Move Everything to Library Folder" onClick=${() => moveAll('library')} />`}
               ${d.counts.library.items > 0 && html`<${Row} label="Move Everything to App Data" onClick=${() => moveAll('appdata')} />`}`}
    <//>`;
}

function Breakins() {
  const [list, setList] = useState(null);
  const load = () => get('/api/auth/breakins').then(setList).catch(toastErr);
  useEffect(load, []);
  return html`
    ${!list ? html`<${Spinner} />` : !list.length ? html`<div class="empty"><${Icon} n="shield" /><b>No Attempts</b>No one has entered a wrong passcode or password.</div>` : html`
      <${List}>${list.map((b) => html`<${Row} label=${`${b.kind === 'pin' ? 'Wrong passcode' : b.kind === 'password' ? 'Wrong password' : 'Biometric failed'}${b.detail ? ` · ${b.detail}` : ''}`}
        sub=${`${new Date(b.ts).toLocaleString()} · ${b.ip} · ${uaName(b.ua)}`} />`)}<//>
      <${List}><${Row} label="Clear Log" danger onClick=${async () => { await del('/api/auth/breakins'); load(); }} /><//>`}`;
}

function Quarantine() {
  const [data, setData] = useState(null);
  const load = () => get('quarantine').then(setData).catch(toastErr);
  useEffect(load, []);
  const days = (t) => Math.max(0, Math.ceil((t - Date.now()) / 86400000));
  return html`
    <div class="list" style="padding:14px 16px;font-size:15px;line-height:1.4">
      Programs and scripts (.exe, .msi, .bat, .apk, .dmg, scripts, or files disguised as photos/videos) found in downloads, archives or imports are never added to your library.
      They're scrambled, made read-only and kept here for ${data?.days ?? 7} days, then deleted automatically. They can't be opened or run from here.</div>
    ${!data ? html`<${Spinner} />` : !data.items.length ? html`<div class="empty"><${Icon} n="shield" /><b>Nothing Quarantined</b>No programs or scripts have been found.</div>` : html`
      <${List}>${data.items.map((q) => html`<div class="row">
        <span class="rmain"><div class="rlabel" style="color:var(--red)">${q.filename}</div>
          <div class="rsub">${q.reason} · ${fmtSize(q.size)}</div>
          <div class="rsub">${q.source ? `From ${q.source} · ` : ''}${fmtAgo(q.created)} · deleted in ${days(q.expires)} day${days(q.expires) === 1 ? '' : 's'}</div></span>
        <button style="color:var(--red);padding:6px" onClick=${async () => { await del(`quarantine/${q.id}`); load(); }}><${Icon} n="trash" /></button></div>`)}<//>
      <${List}><${Row} label="Delete All Now" danger onClick=${async () => { if (await confirmBox('Delete everything in quarantine?', null, 'Delete All', true)) { await del('quarantine'); load(); } }} /><//>`}`;
}

const SECTIONS = {
  quarantine: Quarantine,
  root: Root, security: Security, biometric: Biometric, appearance: Appearance, split: Split, library: Library, playback: Playback,
  encryption: Encryption, import: ImportFolder, storage: Storage, breakins: Breakins,
};

export { bus };
