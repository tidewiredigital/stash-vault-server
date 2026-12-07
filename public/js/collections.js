import { html, useState, useEffect, useStore, app, get, post, patch, del, bus, useBus, cls, thumbUrl, fmtSize } from './lib.js';
import { Icon } from './icons.js';
import { GBtn, NavBar, menu, toast, toastErr, confirmBox, promptBox, Empty, Spinner, List, Row, Seg, runAction } from './ui.js';
import { usePane } from './ctx.js';
import { SplitBtn } from './shell.js';
import { openImport } from './upload.js';
import { lockApp, openActivity } from './common.js';
import { pickFolder } from './pickers.js';
import { ext, contributions } from './ext.js';

const media = (nav, scope, title) => nav.push({ v: 'media', scope, title });

function Cover({ c, glyph, folder, covers }) {
  if (folder) {
    return covers?.length ? html`<div class="art mosaic">${covers.slice(0, 4).map((x) => html`<img src=${thumbUrl(x.id, x.v)} loading="lazy" alt="" />`)}
      <span class="glyph"><${Icon} n="folder" /></span></div>` : html`<div class="art"><${Icon} n="folder" /></div>`;
  }
  return html`<div class="art">${c ? html`<img src=${thumbUrl(c.id, c.v)} loading="lazy" alt="" />` : html`<${Icon} n=${glyph || 'album'} />`}
    ${c && glyph && html`<span class="glyph"><${Icon} n=${glyph} /></span>`}</div>`;
}

async function newAlbum(parentId, folder) {
  const name = await promptBox(folder ? 'New Folder' : 'New Album', { message: folder ? 'Folders hold albums and other folders.' : 'Enter a name for this album.', placeholder: 'Title', ok: 'Save' });
  if (!name) return null;
  try { const a = await post('albums', { name, parentId, folder }); bus.emit('collections-changed'); return a; } catch (e) { toastErr(e); return null; }
}

function albumMenu(anchor, a, reload, nav) {
  return menu(anchor, [
    { label: 'Rename', icon: 'pencil', onClick: async () => { const n = await promptBox(`Rename ${a.folder ? 'Folder' : 'Album'}`, { value: a.name }); if (n) { await patch(`albums/${a.id}`, { name: n }); reload(); } } },
    { label: 'Move to Folder…', icon: 'folder', onClick: async () => { const f = await pickFolder(); if (f !== undefined) { try { await patch(`albums/${a.id}`, { parentId: f.id }); reload(); } catch (e) { toastErr(e); } } } },
    { label: a.pinned ? 'Unpin' : 'Pin', icon: 'pin', onClick: async () => { await patch(`albums/${a.id}`, { pinned: !a.pinned }); reload(); } },
    { sep: true },
    { label: `Delete ${a.folder ? 'Folder' : 'Album'}`, icon: 'trash', danger: true, onClick: async () => {
      if (!await confirmBox(`Delete “${a.name}”?`, a.folder ? 'Albums inside move up a level. No photos are deleted.' : 'The photos and videos stay in your library.', 'Delete', true)) return;
      await del(`albums/${a.id}`); reload();
    } },
  ]);
}

function lp(fn) {
  let t; let fired = false;
  return {
    onTouchStart: (e) => { fired = false; const el = e.currentTarget; t = setTimeout(() => { fired = true; fn(el); }, 480); },
    onTouchMove: () => clearTimeout(t),
    onTouchEnd: (e) => { clearTimeout(t); if (fired) e.preventDefault(); },
    onContextMenu: (e) => { e.preventDefault(); fn(e.currentTarget); },
    onClickCapture: (e) => { if (fired) { e.stopPropagation(); e.preventDefault(); fired = false; } },
  };
}

const openAlbum = (nav, a) => (a.folder ? nav.push({ v: 'folder', id: a.id, title: a.name }) : media(nav, `album:${a.id}`, a.name));

// ---------- Collections tab ----------
export function CollectionsView() {
  const nav = usePane();
  const extSources = contributions(useStore(ext, (s) => s.list), 'sources');
  const [sum, setSum] = useState(null);
  const [albums, setAlbums] = useState(null);
  const [pinnedAlbums, setPinned] = useState([]);
  const [people, setPeople] = useState(null);
  const [tags, setTags] = useState([]);
  const load = () => {
    get('collections/summary').then(setSum).catch(() => {});
    get('albums').then(setAlbums).catch(() => {});
    get('albums?parent=all').then((a) => setPinned(a.filter((x) => x.pinned))).catch(() => {});
    get('performers?sort=count').then((p) => setPeople(p.sort((a, b) => (b.pinned - a.pinned) || (b.count - a.count)))).catch(() => {});
    get('tags').then(setTags).catch(() => {});
  };
  useEffect(load, []);
  useBus('media-changed', load);
  useBus('collections-changed', load);

  const pinned = [
    { label: 'Favorites', scope: 'favorites', glyph: 'heartf', c: sum?.favorites },
    { label: 'Recently Added', scope: 'recent', glyph: 'clock', c: sum?.recent },
    { label: 'Videos', scope: 'videos', glyph: 'video', c: sum?.videos },
  ];
  const more = (e) => menu(e.currentTarget, [
    { label: 'New Album', icon: 'album', onClick: () => newAlbum(null, false) },
    { label: 'New Folder', icon: 'folder', onClick: () => newAlbum(null, true) },
    { label: 'New Person', icon: 'person', onClick: async () => { const n = await promptBox('New Person', { placeholder: 'Name', ok: 'Add' }); if (n) { await post('performers', { name: n }); load(); } } },
    { sep: true },
    { label: 'Upload', icon: 'upload', onClick: () => openImport() },
    { label: 'Activity', icon: 'activity', onClick: () => openActivity(nav) },
    { label: 'Settings', icon: 'gear', onClick: () => nav.setTab('settings') },
    { label: 'Lock Now', icon: 'lock', onClick: lockApp },
  ]);

  return html`<div style="position:absolute;inset:0">
    <div class="scroller pad">
      <div class="section"><div class="section-head"><h2>Pinned</h2></div>
        <div class="hscroll">
          ${pinned.map((p) => html`<button class="tile pressable" onClick=${() => media(nav, p.scope, p.label)}>
            <${Cover} c=${p.c?.cover} glyph=${p.glyph} /><div class="name">${p.label}</div><div class="count">${p.c?.count ?? ''}</div></button>`)}
          ${pinnedAlbums.map((a) => html`<button class="tile pressable" onClick=${() => openAlbum(nav, a)} ...${lp((el) => albumMenu(el, a, load, nav))}>
            <${Cover} c=${a.cover} folder=${a.folder} covers=${a.covers} /><div class="name">${a.name}</div><div class="count">${a.folder ? `${a.children} items` : a.count}</div></button>`)}
        </div></div>

      <div class="section"><div class="section-head"><h2><button class="h-link" onClick=${() => nav.push({ v: 'albums', title: 'Albums' })}>Albums <${Icon} n="chev" /></button></h2>
        <button class="act" aria-label="New album or folder" onClick=${(e) => menu(e.currentTarget, [{ label: 'New Album', icon: 'album', onClick: () => newAlbum(null, false) }, { label: 'New Folder', icon: 'folder', onClick: () => newAlbum(null, true) }])}><${Icon} n="plus" /></button></div>
        ${!albums ? html`<${Spinner} />` : !albums.length ? html`<div class="pad16 muted small" style="padding:0 20px">No albums yet. Tap + to create one.</div>` : html`<div class="hscroll">
          ${albums.map((a) => html`<button class="tile pressable" onClick=${() => openAlbum(nav, a)} ...${lp((el) => albumMenu(el, a, load, nav))}>
            <${Cover} c=${a.cover} folder=${a.folder} covers=${a.covers} /><div class="name">${a.name}</div><div class="count">${a.folder ? `${a.children} item${a.children === 1 ? '' : 's'}` : a.count}</div></button>`)}
        </div>`}</div>

      <div class="section"><div class="section-head"><h2><button class="h-link" onClick=${() => nav.setTab('people')}>People <${Icon} n="chev" /></button></h2></div>
        ${!people ? html`<${Spinner} />` : !people.length ? html`<div class="muted small" style="padding:0 20px">Select photos or videos and choose “Set Person” to build people folders.</div>` : html`<div class="hscroll">
          ${people.slice(0, 30).map((p) => html`<button class="person pressable" onClick=${() => media(nav, `performer:${p.id}`, p.name)}>
            <div class="av">${p.cover ? html`<img src=${thumbUrl(p.cover.id, p.cover.v)} loading="lazy" alt="" />` : html`<${Icon} n="person" />`}</div>
            <div class="name">${p.pinned ? '★ ' : ''}${p.name}</div><div class="count">${p.count}</div></button>`)}
        </div>`}</div>

      ${tags.length > 0 && html`<div class="section"><div class="section-head"><h2><button class="h-link" onClick=${() => nav.setTab('tags')}>Tags <${Icon} n="chev" /></button></h2></div>
        <div class="chips scroll" style="padding:0 20px">${tags.slice(0, 40).map((t) => html`<button class="chip" onClick=${() => media(nav, `tag:${t.id}`, `#${t.name}`)}>#${t.name} <span class="muted">${t.count}</span></button>`)}</div></div>`}

      <div class="section"><div class="section-head"><h2>Media Types</h2></div>
        <${List}>
          <${Row} icon="video" color="#5e5ce6" label="Videos" value=${sum?.videos.count} onClick=${() => media(nav, 'videos', 'Videos')} chevron />
          <${Row} icon="photo" color="#0a84ff" label="Photos" value=${sum?.photos.count} onClick=${() => media(nav, 'photos', 'Photos')} chevron />
          <${Row} icon="gif" color="#ff9f0a" label="GIFs" value=${sum?.gifs.count} onClick=${() => media(nav, 'gifs', 'GIFs')} chevron />
          <${Row} icon="live" color="#ffd60a" label="Live Photos" value=${sum?.live.count} onClick=${() => media(nav, 'live', 'Live Photos')} chevron />
        <//></div>

      ${(sum?.browser.count > 0 || extSources.length > 0) && html`<div class="section"><div class="section-head"><h2>Sources</h2></div>
        <${List}>
          ${sum?.browser.count > 0 && html`<${Row} icon="send" color="#30b0c7" label="Saved from Web Pages" value=${sum.browser.count} onClick=${() => media(nav, 'browser', 'Saved from Web Pages')} chevron />`}
          ${extSources.map((x) => html`<${Row} icon=${x.icon} color=${x.color} label=${x.label} value=${sum?.[x.scope]?.count} onClick=${() => media(nav, x.scope, x.label)} chevron />`)}
        <//></div>`}

      <div class="section"><div class="section-head"><h2>Utilities</h2></div>
        <${List}>
          <${Row} icon="tag" color="#8e8e93" label="Untagged" sub="No people or tags yet" value=${sum?.untagged.count} onClick=${() => media(nav, 'untagged', 'Untagged')} chevron />
          <${Row} icon="dupes" color="#ff9f0a" label="Duplicates" onClick=${() => nav.push({ v: 'duplicates', title: 'Duplicates' })} chevron />
          <${Row} icon="activity" color="#34c759" label="Activity" onClick=${() => openActivity(nav)} chevron />
          <${Row} icon="trash" color="#ff3b30" label="Recently Deleted" value=${sum?.trash.count} onClick=${() => media(nav, 'trash', 'Recently Deleted')} chevron />
        <//></div>
    </div>
    <div class="topfade" />
    <${NavBar} title="Collections" subtitle=${sum ? `${sum.all.count.toLocaleString()} items` : ''} actions=${html`<${GBtn} icon="search" title="Search" onClick=${() => nav.setTab('search')} /><${SplitBtn} /><${GBtn} icon="more" onClick=${more} />`} />
  </div>`;
}

// ---------- albums grid (root or a folder) ----------
export function AlbumsView({ route }) { return html`<${FolderView} route=${{ ...route, id: null }} />`; }

export function FolderView({ route }) {
  const nav = usePane();
  const [list, setList] = useState(null);
  const [info, setInfo] = useState(null);
  const id = route.id;
  const load = () => {
    get(id ? `albums?parent=${id}` : 'albums').then(setList).catch(toastErr);
    if (id) get(`albums/${id}`).then(setInfo).catch(() => {});
  };
  useEffect(load, [id]);
  useBus('collections-changed', load, [id]);
  useBus('media-changed', load, [id]);
  const add = (e) => menu(e.currentTarget, [
    { label: 'New Album', icon: 'album', onClick: async () => { if (await newAlbum(id, false)) load(); } },
    { label: 'New Folder', icon: 'folder', onClick: async () => { if (await newAlbum(id, true)) load(); } },
  ]);
  const more = (e) => menu(e.currentTarget, [
    { label: 'Rename Folder', icon: 'pencil', onClick: async () => { const n = await promptBox('Rename Folder', { value: info?.name }); if (n) { await patch(`albums/${id}`, { name: n }); load(); } } },
    { label: 'Delete Folder', icon: 'trash', danger: true, onClick: async () => {
      if (!await confirmBox(`Delete “${info?.name}”?`, 'Albums inside move up a level.', 'Delete', true)) return;
      await del(`albums/${id}`); bus.emit('collections-changed'); nav.pop();
    } },
  ]);
  return html`<div style="position:absolute;inset:0">
    <div class="scroller pad">
      ${!list ? html`<${Spinner} />` : !list.length ? html`<${Empty} icon=${id ? 'folder' : 'album'} title=${id ? 'Empty Folder' : 'No Albums'} text="Tap + to create an album or folder." />`
        : html`<div class="grid-tiles">${list.map((a) => html`<button class="tile pressable" onClick=${() => openAlbum(nav, a)} ...${lp((el) => albumMenu(el, a, load, nav))}>
          <${Cover} c=${a.cover} folder=${a.folder} covers=${a.covers} /><div class="name">${a.name}</div>
          <div class="count">${a.folder ? `${a.children} item${a.children === 1 ? '' : 's'}` : a.count}</div></button>`)}</div>`}
    </div>
    <div class="topfade" />
    <${NavBar} back onBack=${nav.pop} compact title=${info?.name || route.title || 'Albums'} subtitle=${info?.crumbs?.length ? info.crumbs.map((c) => c.name).join(' / ') : ''}
      actions=${html`<${GBtn} icon="plus" onClick=${add} />${id && html`<${GBtn} icon="more" onClick=${more} />`}`} />
  </div>`;
}

// ---------- performers ----------
export function PerformersView({ isRoot }) {
  const nav = usePane();
  const [list, setList] = useState(null);
  const [q, setQ] = useState('');
  const [sort, setSort] = useState('name');
  const load = () => get(`performers?sort=${sort}`).then(setList).catch(toastErr);
  useEffect(load, [sort]);
  useBus('collections-changed', load, [sort]);
  useBus('media-changed', load, [sort]);
  const shown = (list || []).filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase()));
  const pmenu = (el, p) => menu(el, [
    { label: 'Rename', icon: 'pencil', onClick: async () => { const n = await promptBox('Rename', { value: p.name }); if (n) { try { await patch(`performers/${p.id}`, { name: n }); load(); } catch (e) { toastErr(e); } } } },
    { label: p.pinned ? 'Unfavorite' : 'Favorite', icon: 'star', onClick: async () => { await patch(`performers/${p.id}`, { pinned: !p.pinned }); load(); } },
    { label: 'Remove', icon: 'trash', danger: true, onClick: async () => { if (await confirmBox(`Remove ${p.name}?`, 'Their media stays in your library.', 'Remove', true)) { await del(`performers/${p.id}`); load(); } } },
  ]);
  return html`<div style="position:absolute;inset:0">
    <div class="scroller pad">
      <div class="pad16" style="margin-bottom:16px"><div class="searchfield glass"><${Icon} n="search" /><input aria-label="Search people" placeholder="Search people" value=${q} onInput=${(e) => setQ(e.target.value)} /></div></div>
      ${!list ? html`<${Spinner} />` : !shown.length ? html`<${Empty} icon="people" title=${q ? 'No Matches' : 'No People Yet'} text=${q ? `No one matches “${q}”.` : 'Select photos or videos in your library and tap the person button to add someone.'} />`
        : html`<div class="people">${shown.map((p) => html`<button class="person pressable" onClick=${() => media(nav, `performer:${p.id}`, p.name)} ...${lp((el) => pmenu(el, p))}>
          <div class="av">${p.cover ? html`<img src=${thumbUrl(p.cover.id, p.cover.v)} loading="lazy" alt="" />` : html`<${Icon} n="person" />`}</div>
          <div class="name">${p.pinned ? '★ ' : ''}${p.name}</div><div class="count">${p.count}</div></button>`)}</div>`}
    </div>
    <div class="topfade" />
    <${NavBar} back=${!isRoot} onBack=${nav.pop} title="People" subtitle=${list ? `${list.length} ${list.length === 1 ? 'person' : 'people'}` : ''} actions=${html`
      <${GBtn} icon="sort" title="Sort" onClick=${(e) => menu(e.currentTarget, [{ label: 'Name', checked: sort === 'name', onClick: () => setSort('name') }, { label: 'Most Items', checked: sort === 'count', onClick: () => setSort('count') }])} />
      <${GBtn} icon="plus" title="New Person" onClick=${() => runAction(async () => { const n = await promptBox('New Person', { placeholder: 'Name', ok: 'Add' }); if (n) { await post('performers', { name: n }); load(); } })} />`} />
  </div>`;
}

// ---------- tags ----------
export function TagsView({ isRoot }) {
  const nav = usePane();
  const [list, setList] = useState(null);
  const load = () => get('tags').then(setList).catch(toastErr);
  useEffect(load, []);
  useBus('media-changed', load);
  const tmenu = (el, t) => menu(el, [
    { label: 'Rename', icon: 'pencil', onClick: async () => { const n = await promptBox('Rename Tag', { value: t.name, message: 'Renaming to an existing tag merges them.' }); if (n) { await patch(`tags/${t.id}`, { name: n }); load(); } } },
    { label: 'Delete Tag', icon: 'trash', danger: true, onClick: async () => { if (await confirmBox(`Delete #${t.name}?`, 'Media keeps everything else.', 'Delete', true)) { await del(`tags/${t.id}`); load(); } } },
  ]);
  return html`<div style="position:absolute;inset:0">
    <div class="scroller pad">
      ${!list ? html`<${Spinner} />` : !list.length ? html`<${Empty} icon="tag" title="No Tags Yet" text="Select photos or videos in your library and choose Tags to add some." />`
        : html`<${List}>${list.map((t) => html`<div ...${lp((el) => tmenu(el, t))}><${Row} label=${`#${t.name}`} value=${t.count} onClick=${() => media(nav, `tag:${t.id}`, `#${t.name}`)} chevron /></div>`)}<//>`}
    </div>
    <div class="topfade" />
    <${NavBar} back=${!isRoot} onBack=${nav.pop} title="Tags" subtitle=${list ? `${list.length} ${list.length === 1 ? 'tag' : 'tags'}` : ''} />
  </div>`;
}

// ---------- duplicates ----------
export function DuplicatesView() {
  const nav = usePane();
  const [groups, setGroups] = useState(null);
  const [mode, setMode] = useState('similar');
  const [keep, setKeep] = useState({});
  const load = () => { setGroups(null); get(mode === 'exact' ? 'duplicates?threshold=0' : 'duplicates').then(setGroups).catch(toastErr); };
  useEffect(load, [mode]);
  const merge = async (g) => {
    const keepId = keep[g.items[0].id] || g.items[0].id;
    await post('duplicates/merge', { keepId, removeIds: g.items.map((x) => x.id).filter((x) => x !== keepId) });
    setGroups((gs) => gs.filter((x) => x !== g));
    bus.emit('media-changed');
  };
  const mergeAll = async () => {
    if (!await confirmBox('Merge All?', `Keeps the largest copy in each of ${groups.length} groups and moves the rest to Recently Deleted. Albums, people and tags are combined.`, 'Merge All', true)) return;
    for (const g of groups) await merge(g);
    toast('Merged', 'ok');
  };
  return html`<div style="position:absolute;inset:0">
    <div class="scroller pad">
      <div style="display:flex;justify-content:center;margin-bottom:16px"><${Seg} value=${mode} onChange=${setMode} options=${[['similar', 'Similar'], ['exact', 'Exact']]} /></div>
      ${!groups ? html`<${Spinner} />` : !groups.length ? html`<${Empty} icon="dupes" title="No Duplicates" text="Nothing looks duplicated." />` : groups.map((g) => {
        const k = keep[g.items[0].id] || g.items[0].id;
        return html`<div class="list" style="padding:12px 0">
          <div class="hscroll" style="padding:0 12px">${g.items.map((it) => html`<button class="tile" style="width:110px" onClick=${() => setKeep({ ...keep, [g.items[0].id]: it.id })}>
            <div class="art" style=${`width:110px;height:110px;${it.id === k ? 'outline:3px solid var(--tint);outline-offset:-3px' : ''}`}><img src=${thumbUrl(it.id)} alt="" loading="lazy" />
              ${it.id === k && html`<span class="glyph" style="color:var(--tint)"><${Icon} n="checkc" /></span>`}</div>
            <div class="count small">${it.w}×${it.h}</div><div class="count small">${fmtSize(it.size)}</div></button>`)}</div>
          <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 16px 0">
            <span class="small muted">${g.exact ? 'Exact copies' : 'Similar'} · ${g.items.length} items · tap one to keep</span>
            <button class="gbtn glass" style="height:34px;font-size:15px" onClick=${() => merge(g)}>Merge</button></div>
        </div>`;
      })}
    </div>
    <div class="topfade" />
    <${NavBar} back onBack=${nav.pop} compact title="Duplicates" subtitle=${groups ? `${groups.length} groups` : ''}
      actions=${groups?.length > 0 && html`<${GBtn} label="Merge All" onClick=${mergeAll} />`} />
  </div>`;
}
