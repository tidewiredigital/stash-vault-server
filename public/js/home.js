// Devices & Security: the server's security checklist and the devices signed in to it.
import { html, useState, useEffect, get, post, del, fmtAgo } from './lib.js';
import { List, Row, NavBar, GBtn, Spinner, toast, toastErr, confirmBox } from './ui.js';
import { usePane } from './ctx.js';
import { goHttps } from './auth.js';

export function securityIssues(r) {
  const out = [];
  // HTTPS handled in front of Stash (a reverse proxy or Tailscale address): the browser's side is encrypted, and Require
  // HTTPS would block the proxy's plain connection, so neither suggestion applies
  const proxied = location.protocol === 'https:' && !r.connection?.thisRequestSecure;
  if (!proxied && !r.connection?.thisRequestSecure) out.push({ level: 'warn', title: 'This page uses plain HTTP', text: `Your password and passcode cross the network readable. Open https://${location.host} instead (accept the certificate once).`, fix: 'gohttps' });
  if (!proxied && !r.connection?.requireHttps) out.push({ level: 'warn', title: 'Plain HTTP is allowed', text: 'Turn on Require HTTPS below so nothing can sign in without encryption.', fix: 'https' });
  if (r.encryption?.plain > 0) out.push({ level: 'bad', title: `${r.encryption.plain} files stored readable`, text: 'Turn on Encryption at Rest in Settings so files the server stores itself are encrypted too.' });
  else if (!r.encryption?.enabled) out.push({ level: 'warn', title: 'Server encryption is off', text: 'Files the server saves itself (imports, Send to Server) are stored readable. Turn it on in Settings → Encryption at Rest.' });
  if ((r.auth?.pinLength || 0) < 6) out.push({ level: 'warn', title: `${r.auth?.pinLength}-digit passcode`, text: 'Use 6 digits (Settings → Security → Change Passcode).' });
  const b = Object.values(r.breakinsLastWeek || {}).reduce((a, n) => a + n, 0);
  if (b > 0) out.push({ level: 'warn', title: `${b} failed sign-ins this week`, text: 'See Settings → Security → Break-in Attempts.' });
  if (!r.privacy?.stripGps) out.push({ level: 'warn', title: 'Photo locations are kept', text: 'Files the server imports keep their GPS location.', fix: 'gps' });
  if (r.container?.runningAsRoot) out.push({ level: 'warn', title: 'Container runs as root', text: 'Set PUID=99 and PGID=100 in the Unraid template.' });
  if (r.container?.tlsKeyPrivate === false || r.container?.databasePrivate === false) out.push({ level: 'warn', title: 'File permissions', text: 'The certificate key or database is readable by other users on the server.' });
  return out;
}

export function SecurityView({ active }) {
  const nav = usePane();
  const [r, setR] = useState(null);
  const [sec, setSec] = useState(null);
  const load = () => { get('security/report').then(setR).catch(toastErr); get('/api/auth/security').then(setSec).catch(() => {}); };
  useEffect(() => { if (active) load(); }, [active]);
  const fix = async (what) => {
    try {
      if (what === 'gohttps') { goHttps(); return; }
      if (what === 'https') {
        if (!location.protocol.startsWith('https')) { goHttps(); return; }
        if (!(await confirmBox('Require HTTPS?', 'Plain http:// stops working for every device. The Stash app already uses HTTPS.', 'Require HTTPS'))) return;
        await post('security/settings', { requireHttps: true });
      }
      if (what === 'gps') await post('security/settings', { stripGps: true });
      toast('Done', 'ok'); load();
    } catch (e) { toastErr(e); }
  };
  const issues = r ? securityIssues(r) : [];
  const enc = r?.encryption;
  return html`<div style="position:absolute;inset:0">
    <div class="scroller pad">
      ${!r ? html`<${Spinner} />` : html`
        <${List} head="Checks" foot="This can't see your router: keep the server on your home network and never forward its port to the internet.">
          ${!issues.length && html`<${Row} icon="check" color="#30d158" label="Everything checked looks good" />`}
          ${issues.map((i) => html`<${Row} icon=${i.level === 'bad' ? 'warn' : 'info'} color=${i.level === 'bad' ? '#ff453a' : '#ff9f0a'} label=${i.title} sub=${i.text}
            onClick=${i.fix ? () => fix(i.fix) : null} value=${i.fix ? 'Fix' : ''} />`)}
        <//>
        <${List} head="Encryption">
          <${Row} label="Connection" value=${r.connection.thisRequestSecure ? 'HTTPS' : 'Plain HTTP'} />
          <${Row} label="End-to-end from iPhone" value=${(enc.endToEnd || 0).toLocaleString()} />
          <${Row} label="Encrypted by the server" value=${(enc.serverEncrypted || 0).toLocaleString()} />
          <${Row} label="Stored readable" value=${(enc.plain || 0).toLocaleString()} />
          ${r.connection.requireHttps && html`<${Row} label="Allow Plain HTTP Again" danger onClick=${async () => { if (await confirmBox('Allow plain HTTP?', 'Anyone on your network could read what browsers send over http://.', 'Allow', true)) { await post('security/settings', { requireHttps: false }); load(); } }} />`}
        <//>`}
      ${sec && html`<${List} head="Signed-in Devices" foot="Signing out a device makes it enter the password and passcode again. The Stash app signs back in by itself with the details saved on your iPhone.">
        ${sec.sessions.map((x) => html`<${Row} icon=${/Stash|CFNetwork/.test(x.ua) ? 'lock' : 'desktop'} label=${deviceName(x.ua)} sub=${`${x.ip || '—'} · last active ${fmtAgo(x.last_seen)}`}
          value=${x.current ? 'This browser' : 'Sign Out'} onClick=${x.current ? null : async () => { await del(`security/sessions/${x.ref}`).catch(toastErr); load(); }} />`)}
      <//>`}
    </div>
    <div class="topfade" />
    <${NavBar} back onBack=${nav.pop} title="Devices & Security" actions=${html`<${GBtn} icon="refresh" onClick=${load} />`} />
  </div>`;
}
export const deviceName = (ua = '') => (/Stash|CFNetwork/.test(ua) ? 'Stash for iPhone' : /iPhone/.test(ua) ? 'iPhone · Safari' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
  : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : /Linux/.test(ua) ? 'Linux' : 'Browser')
  + (/Stash|CFNetwork/.test(ua) ? '' : /Firefox/.test(ua) ? ' · Firefox' : /Edg\//.test(ua) ? ' · Edge' : /Chrome/.test(ua) ? ' · Chrome' : /Safari/.test(ua) && !/iPhone/.test(ua) ? ' · Safari' : '');
