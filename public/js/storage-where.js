// Where your photos and videos are stored: the App Data folder (/config, often a cache drive) or the Library folder
// (/library, a folder you map to a storage drive). Shows both places plainly, explains how to add the Library folder,
// and moves the whole library either way (copied, checked, then removed from the old place; resumes after a restart).
import { html, useState, useEffect, get, post, del, fmtSize, cls, ls } from './lib.js';
import { Icon } from './icons.js';
import { toast, toastErr, confirmBox, alertBox } from './ui.js';

const NAME = { appdata: 'App Data folder', library: 'Library folder' };
const n = (x) => Number(x || 0).toLocaleString();
const items = (x) => `${n(x)} ${x === 1 ? 'item' : 'items'}`;

function hostLine(loc, fallback) {
  const h = loc?.mount?.host;
  if (h?.share) return html`On your server: the <b>${h.share.split('/')[0]}</b> share (<code>${h.share}</code>)`;
  if (h?.folder) return html`On your server: <code>${h.folder}</code>${h.drive ? html` on <code>${h.drive}</code>` : ''}`;
  return fallback;
}

function LocCard({ id, loc, count, now, newHere, missing }) {
  const disk = loc?.disk;
  const used = disk ? disk.total - disk.free : 0;
  const pct = disk ? Math.round((used / disk.total) * 100) : 0;
  const mine = disk && count ? Math.max(0.5, (count.bytes / disk.total) * 100) : 0;
  const off = id === 'library' && !loc?.mounted;
  return html`<div class=${cls('stor-loc', now && 'now', off && 'off')} data-loc=${id}>
    <div class="stor-loc-head">
      <span class="stor-ico"><${Icon} n=${id === 'library' ? 'storage' : 'gear'} /></span>
      <div><b>${NAME[id]}</b><div class="small muted">${id === 'library' ? 'Container path /library' : 'Container path /config'}</div></div>
      <div class="stor-tags">${now && html`<span class="stor-tag accent">Media here</span>`}${newHere && html`<span class="stor-tag">New uploads go here</span>`}</div>
    </div>
    <p class="small stor-desc">${id === 'library'
      ? (off ? 'Not set up yet. A folder on a storage drive with room for your whole library.' : 'A folder on your storage drive, with room for your whole library.')
      : 'Your database and settings always stay here. This folder is often on a cache drive: fast, but small.'}</p>
    ${!off && html`<p class="small stor-host">${hostLine(loc, id === 'library' ? 'On your server: the folder you mapped to /library.' : 'On your server: the folder you mapped to /config (media is in /config/media).')}</p>`}
    ${loc?.mount && loc.mount.mapped === false && id === 'appdata' && html`<p class="small stor-warn"><${Icon} n="warn" /> /config isn't mapped to a folder on your server, so everything lives inside the container and would be lost if it's recreated. Map /config to a folder.</p>`}
    ${missing > 0 && html`<p class="small stor-warn"><${Icon} n="warn" /> ${items(missing)} ${missing === 1 ? 'is' : 'are'} stored here, but the folder isn't mapped right now, so ${missing === 1 ? 'it' : 'they'} can't be opened. Map the same folder to /library again and restart the container.</p>`}
    ${!off && html`<dl class="stor-kv">
      <div><dt>Stash photos & videos</dt><dd>${count ? `${items(count.items)} · ${fmtSize(count.bytes)}` : '—'}</dd></div>
      <div><dt>Drive</dt><dd>${disk ? `${fmtSize(disk.free)} free of ${fmtSize(disk.total)}` : 'Size unavailable'}</dd></div>
    </dl>
    ${disk && html`<div class="meter" role="img" aria-label=${`Drive ${pct}% used`}><i class="m-lib" style=${`width:${mine}%`} /><i class="m-other" style=${`width:${Math.max(0, pct - mine)}%`} /></div>`}`}
  </div>`;
}

function SetupSteps() {
  return html`<div class="notice orange stor-setup" data-testid="storage-setup">
    <${Icon} n="info" />
    <div>
      <b>Your photos and videos are stored in the App Data folder</b>
      <p>That folder (/config) is often on a cache drive: fast, but small. To keep your library on a storage drive with more room, give Stash a Library folder:</p>
      <ol>
        <li>Make a folder on your storage drive for Stash (for example a share called <code>stash</code>).</li>
        <li>Open the Stash container's settings in your Docker manager and add a folder (path or volume) mapping: container path <code>/library</code> → that folder, read/write.</li>
        <li>Apply or restart the container, come back here and press <b>Move Everything to the Library Folder</b>.</li>
      </ol>
      <details><summary>Examples</summary>
        <p><b>Unraid:</b> Docker tab → click the Stash icon → Edit → set <b>Library folder</b> to <code>/mnt/user/stash/</code> (or Add another Path with container path <code>/library</code>) → Apply.</p>
        <p><b>docker run:</b> add <code>-v /path/on/storage/stash:/library</code></p>
        <p><b>Docker Compose:</b> under <code>volumes:</code> add <code>- /path/on/storage/stash:/library</code></p>
      </details>
      <p class="small muted">Nothing changes until you choose to move. Thumbnails always stay in App Data so browsing stays fast.</p>
    </div>
  </div>`;
}

export function StorageWhere() {
  const [d, setD] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => get('storage').then(setD).catch(() => {});
  useEffect(() => { load(); }, []);
  useEffect(() => { if (!d?.moving) return undefined; const t = setInterval(load, 1500); return () => clearInterval(t); }, [!!d?.moving]);
  if (!d) return html`<div class="skel" style="height:180px;margin:0 var(--gutter) 24px" />`;
  const lib = d.library; const L = d.locations || {};
  const hasApp = d.counts.appdata.items > 0; const hasLib = d.counts.library.items > 0;
  const isNow = (k) => (d.current === 'mixed' ? (k === 'library' ? hasLib : hasApp) : d.current === k);

  const switchTo = async (to) => {
    setBusy(true);
    try {
      const c = await get(`storage/check?to=${to}`);
      if (!c.ok) {
        await alertBox({ title: 'Not Enough Free Space', message: `Moving needs ${fmtSize(c.needed)}, and ${NAME[to]} has ${fmtSize(Math.max(0, c.free))} free${c.reserve ? ` (Stash keeps ${fmtSize(c.reserve)} spare)` : ''}. Nothing was moved. Free up space or map a bigger folder, then try again.` });
        return;
      }
      const msg = c.items
        ? `${items(c.items)} (about ${fmtSize(c.needed)}) will be copied to the ${NAME[to]}${c.free != null ? `, which has ${fmtSize(c.free)} free` : ''}. Each file is copied and checked, and only then removed from the old place. New uploads will go there too. You can keep using Stash while it runs, and if the server restarts the move picks up where it left off.`
        : `Everything is already there. New uploads will go to the ${NAME[to]} too.`;
      if (!(await confirmBox(c.items ? `Move everything to the ${NAME[to]}?` : `Store new uploads in the ${NAME[to]}?`, msg, c.items ? 'Move' : 'OK'))) return;
      const r = await post('storage/switch', { to });
      toast(r.total ? 'Moving… you can keep using Stash' : `New uploads go to the ${NAME[to]}`, 'ok');
      load();
    } catch (e) { toastErr(e); } finally { setBusy(false); }
  };
  const stop = async () => {
    if (!(await confirmBox('Stop moving?', 'Items already moved stay in their new place, the rest stay where they are. You can start again any time.', 'Stop'))) return;
    try { await del('storage/move'); load(); } catch (e) { toastErr(e); }
  };

  const m = d.moving;
  const pctDone = m ? Math.round((m.bytesTotal ? m.bytesDone / m.bytesTotal : m.done / Math.max(1, m.total)) * 100) : 0;
  return html`<section class="stor" data-testid="storage-where">
    ${!lib.mounted && html`<${SetupSteps} />`}
    ${lib.mounted && !lib.writable && html`<div class="notice red"><${Icon} n="warn" /><span>The Library folder is mapped but Stash can't write to it. Check that the mapping is read/write and that the folder's owner matches the container's user.</span></div>`}
    ${d.paused && !m && html`<div class="notice orange"><${Icon} n="warn" /><span>A move to the ${NAME[d.paused.to]} is waiting${d.paused.reason === 'library_missing' ? ' for the Library folder to be mapped again' : ''}. It carries on by itself when the server starts with the folder in place.</span></div>`}
    <div class="stor-now">
      <span class="muted">Your photos and videos are stored in</span>
      <b data-testid="storage-current">${d.current === 'mixed' ? 'Both places' : `The ${NAME[d.current]}`}</b>
    </div>
    <div class="stor-grid">
      <${LocCard} id="appdata" loc=${L.appdata} count=${d.counts.appdata} now=${isNow('appdata')} newHere=${d.newItems === 'appdata'} />
      <${LocCard} id="library" loc=${L.library || lib} count=${d.counts.library} now=${isNow('library')} newHere=${d.newItems === 'library'} missing=${d.unreachable} />
    </div>
    ${m ? html`<div class="stor-move">
        <div class="stor-move-head"><b>${m.finishing ? 'Finishing up…' : `Moving to the ${NAME[m.to]}…`}</b><span class="muted small">${n(m.done)} of ${items(m.total)} · ${fmtSize(m.bytesDone)} of ${fmtSize(m.bytesTotal)}</span></div>
        <div class="meter" role="progressbar" aria-valuenow=${pctDone} aria-valuemin="0" aria-valuemax="100"><i class="m-lib" style=${`width:${pctDone}%`} /></div>
        ${m.failed > 0 && html`<p class="small stor-warn">${items(m.failed)} couldn't be moved and stayed where ${m.failed === 1 ? 'it was' : 'they were'}.</p>`}
        <button class="btn small" onClick=${stop}>Stop</button>
      </div>`
    : html`<div class="stor-actions">
        ${lib.ready && (d.current !== 'library' || d.newItems !== 'library') && html`<button class="btn primary" disabled=${busy} onClick=${() => switchTo('library')}><${Icon} n="storage" />Move Everything to the Library Folder</button>`}
        ${(hasLib && lib.ready) || (d.newItems === 'library' && !hasApp) ? html`<button class="btn" disabled=${busy} onClick=${() => switchTo('appdata')}>Move Everything to App Data</button>` : null}
        ${d.current === 'mixed' && html`<span class="small muted">Some items are in each place. Moving everything puts them all in one.</span>`}
      </div>`}
  </section>`;
}

/** first-run notice on the Overview: media still in App Data and no Library folder mapped */
export function StorageHint({ onOpen }) {
  const [d, setD] = useState(null);
  const [hidden, setHidden] = useState(() => ls.get('storageHintHidden', false));
  useEffect(() => { if (!hidden) get('storage').then(setD).catch(() => {}); }, []);
  if (hidden || !d || d.library.mounted) return null;
  return html`<div class="notice orange stor-hint" data-testid="storage-hint">
    <${Icon} n="storage" />
    <span><b>Your photos and videos are stored in the App Data folder</b>, which is often a cache drive. Choose where Stash keeps your library.</span>
    <button class="btn small primary" onClick=${onOpen}>Choose…</button>
    <button class="btn small" aria-label="Hide" onClick=${() => { ls.set('storageHintHidden', true); setHidden(true); }}>Not Now</button>
  </div>`;
}
