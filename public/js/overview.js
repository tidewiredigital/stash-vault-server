// Overview: what the server is doing for your iPhone — backups, storage, library, devices, activity, health — at a glance.
import { html, useState, useEffect, useStore, app, get, post, bus, useBus, cls, fmtSize, fmtAgo, thumbUrl } from './lib.js';
import { Icon } from './icons.js';
import { NavBar, GBtn, toast, toastErr, promptBox, confirmBox } from './ui.js';
import { usePane } from './ctx.js';
import { e2e, unlockE2E, lockE2E } from './e2e.js';
import { openImport } from './upload.js';
import { securityIssues, deviceName } from './home.js';
import { ext, contributions } from './ext.js';
import { StorageHint } from './storage-where.js';

const n = (x) => Number(x || 0).toLocaleString();
const plural = (x, w, ws = `${w}s`) => `${n(x)} ${x === 1 ? w : ws}`;
const fmtUptime = (s) => (s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`);

export async function askRecoveryKey() {
  if (!e2e.get().supported) { toast(`Open https://${location.host} to see iPhone backups. Browsers only decrypt on secure pages.`, 'info', 5000); return; }
  const code = await promptBox('Unlock iPhone Backups', { message: 'Enter the recovery key from the Stash app (Settings → Encryption → Show Recovery Key). Your photos are decrypted in this browser only.', placeholder: 'XXXX-XXXX-…', ok: 'Unlock', autocapitalize: 'characters' });
  if (!code) return;
  try { await unlockE2E(code); toast('iPhone backups unlocked in this browser', 'ok'); setTimeout(() => location.reload(), 600); } catch (e) { toastErr(e); }
}

/** a dashboard card */
export function Card({ title, icon, tone, action, onAction, span = 6, children, class: c = '', label }) {
  return html`<section class=${cls('card', `span-${span}`, c)} aria-label=${label || title}>
    ${title && html`<header class="card-head">
      <h2>${icon && html`<span class=${cls('card-ico', tone)}><${Icon} n=${icon} /></span>`}${title}</h2>
      ${action && html`<button class="link-btn" onClick=${onAction}>${action}<${Icon} n="chev" /></button>`}
    </header>`}
    ${children}
  </section>`;
}

const Stat = ({ label, value, sub, warn, onClick, icon }) => html`<button class="stat" onClick=${onClick} disabled=${!onClick} aria-label=${`${value} ${label}${sub ? `, ${sub}` : ''}`}>
  ${icon && html`<${Icon} n=${icon} />`}<span class="stat-v">${value}</span><span class="stat-l">${label}</span>${sub && html`<span class=${cls('stat-s', warn && 'warn')}>${sub}</span>`}</button>`;

const SOURCE = {
  app: { icon: 'iphone', tone: 'accent', text: (b) => `Backed up ${plural(b.count, 'item')} from iPhone` },
  upload: { icon: 'upload', tone: 'teal', text: (b) => `Uploaded ${plural(b.count, 'item')} from a browser` },
  import: { icon: 'import', tone: 'orange', text: (b) => `Imported ${plural(b.count, 'item')} from the import folder` },
  browser: { icon: 'send', tone: 'teal', text: (b) => `Saved ${plural(b.count, 'item')} from web pages` },
};
const TASK_ICON = { import: 'import', encrypt: 'shield', convert: 'film', transcode: 'film' };

/** one feed out of the server's activity list, Send to Server jobs and recent additions */
export function activityFeed(a) {
  if (!a) return [];
  const out = [];
  for (const t of a.tasks || []) out.push({ key: `t${t.id}`, at: t.at, icon: TASK_ICON[t.type] || 'activity', tone: t.status === 'failed' ? 'red' : 'accent', title: t.title, sub: t.detail, status: t.status, progress: t.progress });
  for (const j of a.jobs || []) {
    out.push({ key: `j${j.id}`, at: j.at, icon: 'send', tone: j.status === 'failed' ? 'red' : 'teal', title: j.title || hostOf(j.url) || 'Send to Server',
      sub: j.status === 'done' ? `Send to Server · ${plural(j.imported, 'item')} saved${j.failed ? `, ${j.failed} failed` : ''}` : `Send to Server · ${j.status}`,
      status: j.status === 'done' ? 'done' : j.status === 'failed' ? 'failed' : j.status === 'cancelled' ? 'cancelled' : 'running' });
  }
  const importTask = (a.tasks || []).some((t) => t.type === 'import');
  for (const b of a.batches || []) {
    if (b.source === 'import' && importTask) continue; // already shown by its task
    const s = SOURCE[b.source]; if (!s) continue;
    out.push({ key: `b${b.source}${b.at}`, at: b.at, icon: s.icon, tone: s.tone, title: s.text(b), sub: fmtSize(b.bytes), status: 'done' });
  }
  return out.sort((x, y) => y.at - x.at);
}
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

export function FeedRow({ it }) {
  return html`<li class="feed-row">
    <span class=${cls('feed-ico', it.tone)}><${Icon} n=${it.icon} /></span>
    <div class="feed-main">
      <div class="feed-title">${it.title}</div>
      <div class="feed-sub">${it.sub ? html`<span>${it.sub}</span>` : null}${it.status === 'failed' ? html`<span class="tag red">Failed</span>` : it.status === 'running' ? html`<span class="tag accent">${it.progress ? `${Math.round(it.progress * 100)}%` : 'Running'}</span>` : null}</div>
      ${it.status === 'running' && it.progress > 0 && html`<div class="bar" role="progressbar" aria-valuenow=${Math.round(it.progress * 100)} aria-valuemin="0" aria-valuemax="100"><i style=${`width:${Math.round(it.progress * 100)}%`} /></div>`}
    </div>
    <time class="feed-time" datetime=${new Date(it.at).toISOString()}>${fmtAgo(it.at)}</time>
  </li>`;
}

export function OverviewView({ active }) {
  const nav = usePane();
  const auth = useStore(app, (x) => x.auth);
  const keys = useStore(e2e);
  const extList = useStore(ext, (s) => s.list);
  const [o, setO] = useState(null);
  const [report, setReport] = useState(null);
  const [recent, setRecent] = useState(null);
  const [failed, setFailed] = useState(false);
  const main = auth?.vault === 'main';
  const load = () => {
    get('overview').then((x) => { setO(x); setFailed(false); }).catch(() => setFailed(true));
    get('media?scope=recent&limit=12').then((r) => setRecent(r.items)).catch(() => setRecent([]));
    if (main) get('security/report').then(setReport).catch(() => {});
  };
  useEffect(() => { if (!active) return; load(); const t = setInterval(load, 10_000); return () => clearInterval(t); }, [active]);
  useBus('media-changed', () => { if (active) load(); }, [active]);

  const L = o?.library; const B = o?.backups; const H = o?.health;
  const issues = report ? securityIssues(report) : [];
  const disk = o?.storage?.disk;
  const used = disk ? disk.total - disk.free : 0;
  const pct = disk ? Math.round((used / disk.total) * 100) : 0;
  const libPct = disk && L ? Math.max(0.5, (L.bytes / disk.total) * 100) : 0;
  const feed = activityFeed(o?.activity).slice(0, 6);
  const running = feed.filter((x) => x.status === 'running').length;
  const extCards = contributions(extList, 'overviewCard');
  const media = (scope, title) => nav.openIn('library', { v: 'media', scope, title });

  const status = !o ? null : issues.some((i) => i.level === 'bad') ? { tone: 'red', text: 'Needs attention' }
    : issues.length ? { tone: 'orange', text: `${plural(issues.length, 'suggestion')}` } : { tone: 'green', text: 'Everything looks good' };

  return html`<div class="view">
    <div class="scroller pad dash" tabindex="-1">
      <div class="dash-hero">
        <div>
          <h1 class="hero-title">${L ? html`${n(L.total)} <span>${L.total === 1 ? 'item' : 'items'} in your library</span>` : 'Overview'}</h1>
          <p class="hero-sub">${status && main ? html`<button class=${cls('status-pill', status.tone)} onClick=${() => nav.push({ v: 'security' })}><i />${status.text}</button>` : null}
            ${running > 0 && html`<button class="status-pill accent" onClick=${() => nav.setTab('activity')}><i class="pulse" />${running} running</button>`}
            ${L && html`<span class="muted">${fmtSize(L.bytes)} stored</span>`}</p>
        </div>
        <div class="hero-actions">
          <button class="btn" onClick=${() => openImport()}><${Icon} n="upload" />Upload</button>
          <button class="btn primary" onClick=${() => nav.setTab('library')}><${Icon} n="library" />Open Library</button>
        </div>
      </div>

      ${main && html`<${StorageHint} onOpen=${() => nav.openIn('settings', { v: 'settings', section: 'storage' })} />`}
      ${failed && !o && html`<div class="notice red"><${Icon} n="warn" /><span>Couldn't load the overview. It will try again in a few seconds.</span></div>`}

      <div class="dash-grid">
        <${Card} title="iPhone Backups" icon="iphone" tone="accent" span=${main ? 7 : 12}>
          ${!B ? html`<div class="skel" style="height:118px" />` : !B.items && !B.endToEnd ? html`
            <div class="card-empty">
              <${Icon} n="cloud" />
              <div><b>No backups yet</b><p>Connect the Stash app on your iPhone to this server. Backups and offloaded photos show up here, end-to-end encrypted.</p></div>
            </div>` : html`
            <div class="big-line">
              <div><div class="big-num">${B.last ? fmtAgo(B.last) : 'Never'}</div><div class="muted small">Last backup${B.last ? ` · ${new Date(B.last).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : ''}</div></div>
              <div><div class="big-num">${n(B.items)}</div><div class="muted small">Items backed up · ${fmtSize(B.bytes)}</div></div>
              <div><div class="big-num">${n(B.lastDay)}</div><div class="muted small">In the last 24 hours</div></div>
            </div>`}
          ${B && (B.items > 0 || B.endToEnd > 0) && html`<div class=${cls('e2e-row', B.endToEnd > 0 ? (keys.unlocked ? 'ok' : 'sealed') : 'warn')}>
            <${Icon} n=${B.endToEnd > 0 ? 'lock' : 'info'} />
            <div class="e2e-text">${B.endToEnd > 0 ? html`
              <b>End-to-end encrypted · ${plural(B.endToEnd, 'item')}</b>
              <span>${keys.unlocked ? 'Unlocked in this browser only. Forgotten when you lock or close the tab.' : !keys.supported ? `To view them here, open https://${location.host}. Browsers only decrypt on secure pages.` : 'The server only stores ciphertext. Your recovery key opens them in this browser.'}</span>` : html`
              <b>Not end-to-end encrypted</b><span>These backups are readable on the server. Turn on end-to-end encryption in the Stash app (Settings → Encryption).</span>`}</div>
            ${B.endToEnd > 0 && keys.supported && (keys.unlocked
              ? html`<button class="btn small" onClick=${async () => { if (await confirmBox('Lock iPhone backups?', 'They show as locked again until you enter the recovery key.', 'Lock')) { lockE2E(); location.reload(); } }}>Lock</button>`
              : html`<button class="btn small primary" onClick=${askRecoveryKey}>Unlock</button>`)}
          </div>`}
        <//>

        ${main && html`<${Card} title="Storage" icon="storage" tone="purple" span=${5} action="Details" onAction=${() => nav.openIn('settings', { v: 'settings', section: 'storage' })}>
          ${!o ? html`<div class="skel" style="height:118px" />` : html`
            <div class="meter-head"><span class="big-num">${disk ? fmtSize(disk.free) : '—'}</span><span class="muted small">${disk ? `free of ${fmtSize(disk.total)}` : 'Disk size unavailable'}</span></div>
            ${disk && html`<div class="meter" role="img" aria-label=${`Disk ${pct}% used; the library uses ${fmtSize(L.bytes)}`}>
              <i class="m-lib" style=${`width:${libPct}%`} /><i class="m-other" style=${`width:${Math.max(0, pct - libPct)}%`} /></div>
              <div class="legend"><span><i class="m-lib" />Library ${fmtSize(L.bytes)}</span><span><i class="m-other" />Other ${fmtSize(Math.max(0, used - L.bytes))}</span><span><i class="m-free" />Free ${pct < 100 ? `${100 - pct}%` : '0%'}</span></div>`}
            <dl class="kv-list">
              ${L.trash > 0 && html`<div><dt>Recently Deleted</dt><dd><button class="link-btn" onClick=${() => media('trash', 'Recently Deleted')}>${plural(L.trash, 'item')} · ${fmtSize(L.trashBytes)}</button></dd></div>`}
              <div><dt>Converted copies</dt><dd>${n(L.copies)}</dd></div>
            </dl>`}
        <//>`}

        <${Card} title="Library" icon="library" tone="blue" span=${12} action="Open" onAction=${() => nav.setTab('library')}>
          <div class="stats">
            <${Stat} icon="photo" label="Photos" value=${L ? n(L.photos) : '—'} onClick=${() => media('photos', 'Photos')} />
            <${Stat} icon="video" label="Videos" value=${L ? n(L.videos) : '—'} sub=${L?.toConvert ? `${L.toConvert} to convert` : null} warn onClick=${() => media('videos', 'Videos')} />
            <${Stat} icon="album" label="Albums" value=${L ? n(L.albums) : '—'} sub=${L?.folders ? plural(L.folders, 'folder') : null} onClick=${() => nav.setTab('collections')} />
            <${Stat} icon="people" label="People" value=${L ? n(L.people) : '—'} onClick=${() => nav.setTab('people')} />
            <${Stat} icon="tag" label="Tags" value=${L ? n(L.tags) : '—'} onClick=${() => nav.setTab('tags')} />
            <${Stat} icon="heart" label="Favorites" value=${L ? n(L.favorites) : '—'} onClick=${() => media('favorites', 'Favorites')} />
          </div>
        <//>

        <${Card} title="Recent Activity" icon="activity" tone="green" span=${main ? 7 : 12} action="All activity" onAction=${() => nav.setTab('activity')}>
          ${!o ? html`<div class="skel" style="height:180px" />` : !feed.length ? html`<div class="card-empty"><${Icon} n="activity" /><div><b>Nothing yet</b><p>Backups, imports, Send to Server jobs and video conversions show up here.</p></div></div>`
            : html`<ul class="feed">${feed.map((it) => html`<${FeedRow} key=${it.key} it=${it} />`)}</ul>`}
        <//>

        ${main && html`<${Card} title="Server Health" icon="server" tone="teal" span=${5} action="Security check" onAction=${() => nav.push({ v: 'security' })}>
          ${!H ? html`<div class="skel" style="height:180px" />` : html`<ul class="health">
            <li><span>Connection</span>${H.thisRequestSecure ? html`<b class="ok"><${Icon} n="lock" />HTTPS</b>` : html`<b class="warn" title=${`Open https://${location.host}`}><${Icon} n="warn" />Plain HTTP</b>`}</li>
            <li><span>Encryption at rest</span>${H.encryptionAtRest.enabled ? html`<b class=${H.encryptionAtRest.keyLoaded || !H.encryptionAtRest.configured ? 'ok' : 'warn'}>${H.encryptionAtRest.keyLoaded || !H.encryptionAtRest.configured ? 'On' : 'On · locked'}</b>` : html`<b class="muted">Off</b>`}</li>
            <li><span>End-to-end backups</span><b class=${B?.endToEnd ? 'ok' : 'muted'}>${B?.endToEnd ? `${n(B.endToEnd)} items` : 'None'}</b></li>
            <li><span>Video conversion</span><b>${H.hardwareVideo ? 'Intel Quick Sync' : 'CPU'}</b></li>
            <li><span>Version</span><b>${o.version}</b></li>
            <li><span>Running for</span><b>${fmtUptime(H.uptime)}</b></li>
          </ul>
          ${issues.length > 0 && html`<button class="notice orange as-btn" onClick=${() => nav.push({ v: 'security' })}><${Icon} n="shield" /><span><b>${issues[0].title}</b>${issues.length > 1 ? ` and ${issues.length - 1} more` : ''}</span><${Icon} n="chev" /></button>`}`}
        <//>`}

        <${Card} title="Recently Added" icon="clock" tone="orange" span=${main ? 7 : 12} action="See all" onAction=${() => media('recent', 'Recently Added')}>
          ${!recent ? html`<div class="skel" style="height:96px" />` : !recent.length ? html`<div class="card-empty"><${Icon} n="photo" /><div><b>Nothing added in the last 30 days</b><p>Drop photos and videos anywhere on this page to upload them.</p></div></div>`
            : html`<div class="thumbs">${recent.slice(0, 12).map((m, i) => html`<button class="thumb" aria-label=${`Open item ${i + 1}`} onClick=${() => nav.openViewer({ items: recent, index: i, scope: 'recent' })}>
                <img src=${thumbUrl(m.id, m.v)} alt="" loading="lazy" onLoad=${(e) => e.target.classList.add('ok')} />${m.k === 'video' && html`<span class="dur"><${Icon} n="play" /></span>`}</button>`)}</div>`}
        <//>

        ${main && html`<${Card} title="Devices" icon="desktop" tone="indigo" span=${5} action="Manage" onAction=${() => nav.push({ v: 'security' })}>
          ${!o?.devices ? html`<div class="skel" style="height:96px" />` : html`<ul class="devices">
            ${o.devices.slice(0, 4).map((d) => html`<li>
              <span class="dev-ico"><${Icon} n=${/Stash|CFNetwork/.test(d.ua) ? 'iphone' : /iPhone|Android/.test(d.ua) ? 'iphone' : 'desktop'} /></span>
              <div><b>${deviceName(d.ua)}</b><span>${d.current ? 'This browser' : `Active ${fmtAgo(d.lastSeen)}`}${d.ip ? ` · ${d.ip.replace(/^::ffff:/, '')}` : ''}</span></div>
              ${d.current && html`<span class="tag accent">You</span>`}
            </li>`)}
            ${o.devices.length > 4 && html`<li class="muted small more">+ ${o.devices.length - 4} more</li>`}
          </ul>`}
        <//>`}

        ${main && o?.importFolder?.exists && html`<${Card} title="Import Folder" icon="import" tone="orange" span=${extCards.length ? 6 : 12}>
          <div class="row-split">
            <div><div class="big-num">${o.importFolder.count ? `${n(o.importFolder.count)}${o.importFolder.more ? '+' : ''}` : 'Empty'}</div>
              <div class="muted small">${o.importFolder.count ? `files waiting · ${fmtSize(o.importFolder.bytes)}` : 'Copy files into the import folder on your server, then import them here.'}</div></div>
            <div class="row-actions">
              <button class="btn" onClick=${() => nav.openIn('settings', { v: 'settings', section: 'import' })}>Options</button>
              <button class="btn primary" disabled=${!o.importFolder.count} onClick=${async () => { try { await post('import/folder/run', {}); toast('Importing. See Activity.', 'ok'); setTimeout(load, 800); } catch (e) { toastErr(e); } }}>Import Now</button>
            </div>
          </div>
        <//>`}

        ${extCards.map((C) => html`<${C} nav=${nav} Card=${Card} active=${active} />`)}
      </div>
    </div>
    <div class="topfade" />
    <${NavBar} title="Overview" actions=${html`<${GBtn} icon="search" title="Search" onClick=${() => nav.setTab('search')} />`} />
  </div>`;
}

export { bus };
