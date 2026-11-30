import { html, useState, useEffect, useRef, get, thumbUrl, fmtDur } from './lib.js';
import { Icon } from './icons.js';
import { Spinner, Empty, List, Row } from './ui.js';
import { usePane } from './ctx.js';

export function SearchView({ active }) {
  const nav = usePane();
  const [q, setQ] = useState('');
  const [r, setR] = useState(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef();
  useEffect(() => {
    if (!q.trim()) { setR(null); return; }
    setBusy(true);
    const t = setTimeout(() => get(`search?q=${encodeURIComponent(q)}`).then(setR).catch(() => {}).finally(() => setBusy(false)), 220);
    return () => clearTimeout(t);
  }, [q]);
  const media = (scope, title) => nav.push({ v: 'media', scope, title });
  const W = nav.width; const cols = W > 600 ? 5 : 3; const cell = (W - 2 * (cols - 1)) / cols;
  return html`<div style="position:absolute;inset:0">
    <div class="scroller searchscroll" tabindex="-1">
      ${!q.trim() ? html`<${Empty} icon="search" title="Search Your Library" text="Find photos and videos by file name, caption, person, tag or album." />`
      : busy && !r ? html`<${Spinner} />`
      : r && !r.performers.length && !r.tags.length && !r.albums.length && !r.media.length ? html`<${Empty} icon="search" title="No Results" text=${`Nothing matches “${q}”.`} />`
      : r && html`
        ${r.performers.length > 0 && html`<div class="section"><div class="section-head"><h2>People</h2></div><div class="hscroll">
          ${r.performers.map((p) => html`<button class="person" onClick=${() => media(`performer:${p.id}`, p.name)}>
            <div class="av">${p.cover ? html`<img src=${thumbUrl(p.cover.id, p.cover.v)} alt="" />` : html`<${Icon} n="person" />`}</div><div class="name">${p.name}</div><div class="count">${p.count}</div></button>`)}</div></div>`}
        ${(r.albums.length > 0 || r.tags.length > 0) && html`<${List}>
          ${r.albums.map((a) => html`<${Row} icon=${a.folder ? 'folder' : 'album'} color="#0a84ff" label=${a.name} value=${a.folder ? '' : a.count}
            onClick=${() => (a.folder ? nav.push({ v: 'folder', id: a.id, title: a.name }) : media(`album:${a.id}`, a.name))} chevron />`)}
          ${r.tags.map((t) => html`<${Row} icon="tag" color="#8e8e93" label=${`#${t.name}`} onClick=${() => media(`tag:${t.id}`, `#${t.name}`)} chevron />`)}
        <//>`}
        ${r.media.length > 0 && html`<div class="section-head"><h2>Photos & Videos</h2><span class="muted small">${r.media.length}</span></div>
          <div style="display:flex;flex-wrap:wrap;gap:2px">${r.media.map((m, i) => html`<button class="cell" style=${`position:relative;width:${cell}px;height:${cell}px`}
            onClick=${() => nav.openViewer({ items: r.media, index: i, scope: 'search' })}>
            <img class="ok" src=${thumbUrl(m.id, m.v)} loading="lazy" alt="" />${m.k === 'video' && html`<span class="dur">${fmtDur(m.d)}</span>`}</button>`)}</div>`}`}
    </div>
    <div class="topfade" />
    <div class="navbar searchbar">
      <form class="searchfield glass" onSubmit=${(e) => { e.preventDefault(); ref.current?.blur(); }}><${Icon} n="search" />
        <input ref=${ref} type="search" aria-label="Search your library" placeholder="Search photos, people, tags, albums" value=${q} onInput=${(e) => setQ(e.target.value)} autocapitalize="off" />
        ${q && html`<button type="button" style="color:var(--label3)" onClick=${() => setQ('')}><${Icon} n="x" /></button>`}</form>
    </div>
  </div>`;
}
