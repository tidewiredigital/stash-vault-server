import { html, useState, useEffect, useRef, useMemo, useCallback, useStore, app, get, post, patch, del, bus, useBus, cls, thumbUrl, fmtDur, monthName, clamp, ls } from './lib.js';
import { Icon } from './icons.js';
import { GBtn, NavBar, Seg, menu, toast, toastErr, confirmBox, promptBox, Empty, Spinner } from './ui.js';
import { usePane } from './ctx.js';
import { SplitBtn } from './shell.js';
import { itemMenu, shareItems, trashItems, restoreItems, deleteForever, setFavorite, addToAlbum, setPerformers, editTags, renameItems, downloadItems, convertItems, removeFromAlbum } from './actions.js';
import { openImport } from './upload.js';
import { lockApp, openActivity } from './common.js';
import { e2e, unlockE2E } from './e2e.js';

const GAP = 2;
const ZOOMS = [2, 3, 4, 5, 7, 10];

// ---------- virtualized grid ----------
export function MediaGrid({ items, cols, scrollerRef, selecting, selected, onTap, onLongPress, onDragSelect, topPad = 0, onVisible }) {
  const nav = usePane();
  const gridRef = useRef();
  const [range, setRange] = useState([0, 60]);
  const width = Math.max(100, nav.width);
  const cell = (width - GAP * (cols - 1)) / cols;
  const rowH = cell + GAP;
  const rows = Math.ceil(items.length / cols);
  const showDur = useStore(app, (s) => s.settings['library.showDurations'] !== false);

  const update = useCallback(() => {
    const sc = scrollerRef.current; if (!sc || !gridRef.current) return;
    const top = sc.scrollTop - gridRef.current.offsetTop;
    const first = Math.max(0, Math.floor(top / rowH) - 4);
    const last = Math.min(rows, Math.ceil((top + sc.clientHeight) / rowH) + 4);
    setRange((r) => (r[0] === first * cols && r[1] === last * cols ? r : [first * cols, last * cols]));
    onVisible?.(clamp(Math.floor((top + topPad) / rowH) * cols, 0, items.length - 1));
  }, [rowH, rows, cols, items.length]);

  useEffect(() => {
    const sc = scrollerRef.current; if (!sc) return;
    let raf = 0;
    const on = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(update); };
    sc.addEventListener('scroll', on, { passive: true });
    update();
    return () => { sc.removeEventListener('scroll', on); cancelAnimationFrame(raf); };
  }, [update]);

  // ----- drag to select (swipe across thumbnails like Photos) -----
  const drag = useRef(null);
  const idxAt = (x, y) => {
    const r = gridRef.current.getBoundingClientRect();
    const c = clamp(Math.floor((x - r.left) / (cell + GAP)), 0, cols - 1);
    const rr = Math.max(0, Math.floor((y - r.top) / rowH));
    return clamp(rr * cols + c, 0, items.length - 1);
  };
  const onTouchStart = (e) => {
    if (!selecting || e.touches.length !== 1) return;
    const t = e.touches[0];
    const i = idxAt(t.clientX, t.clientY);
    drag.current = { x: t.clientX, y: t.clientY, start: i, active: false, mode: !selected.has(items[i]?.id), base: new Set(selected), lastY: t.clientY };
  };
  const onTouchMove = (e) => {
    const d = drag.current; if (!d) return;
    const t = e.touches[0];
    if (!d.active) {
      const dx = Math.abs(t.clientX - d.x); const dy = Math.abs(t.clientY - d.y);
      if (dx > 10 && dx > dy) d.active = true; else if (dy > 10) { drag.current = null; return; } else return;
    }
    e.preventDefault();
    d.lastY = t.clientY; d.lastX = t.clientX;
    apply(d);
    autoscroll(d);
  };
  const apply = (d) => {
    const cur = idxAt(d.lastX, d.lastY);
    const [a, b] = d.start <= cur ? [d.start, cur] : [cur, d.start];
    const next = new Set(d.base);
    for (let i = a; i <= b; i++) { const id = items[i]?.id; if (id == null) continue; d.mode ? next.add(id) : next.delete(id); }
    onDragSelect(next);
  };
  const autoscroll = (d) => {
    cancelAnimationFrame(d.raf);
    const sc = scrollerRef.current; const r = sc.getBoundingClientRect();
    const edge = 90;
    let v = 0;
    if (d.lastY < r.top + edge + topPad * 0.5) v = -Math.ceil((r.top + edge + topPad * 0.5 - d.lastY) / 6);
    else if (d.lastY > r.bottom - edge) v = Math.ceil((d.lastY - (r.bottom - edge)) / 6);
    if (!v) return;
    const step = () => { if (drag.current !== d) return; sc.scrollTop += v; apply(d); d.raf = requestAnimationFrame(step); };
    d.raf = requestAnimationFrame(step);
  };
  const onTouchEnd = () => { if (drag.current) cancelAnimationFrame(drag.current.raf); drag.current = null; };

  // ----- long press -----
  const lp = useRef(null);
  const cellTouchStart = (e, it) => {
    if (selecting) return;
    const t = e.touches[0];
    lp.current = { x: t.clientX, y: t.clientY, fired: false, timer: setTimeout(() => { lp.current.fired = true; onLongPress?.(it, e.currentTarget || { x: t.clientX, y: t.clientY }); }, 480), el: e.currentTarget };
  };
  const cellTouchMove = (e) => {
    if (!lp.current) return;
    const t = e.touches[0];
    if (Math.hypot(t.clientX - lp.current.x, t.clientY - lp.current.y) > 8) clearTimeout(lp.current.timer);
  };
  const cellTouchEnd = (e) => { if (lp.current) { clearTimeout(lp.current.timer); if (lp.current.fired) e.preventDefault(); } };

  const out = [];
  for (let i = range[0]; i < Math.min(range[1], items.length); i++) {
    const it = items[i];
    const r = Math.floor(i / cols); const c = i % cols;
    const sel = selecting && selected.has(it.id);
    out.push(html`<div key=${it.id} class=${cls('cell', sel && 'selected')} data-i=${i} role="button" tabindex="0"
      aria-label=${`${it.k === 'video' ? 'Video' : it.k === 'gif' ? 'GIF' : it.k === 'live' ? 'Live Photo' : 'Photo'}, ${new Date(it.a).toLocaleDateString()}${it.f ? ', favorite' : ''}`} aria-pressed=${selecting ? !!sel : undefined}
      onKeyDown=${(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onTap(i, e); } }}
      style=${`left:${c * (cell + GAP)}px;top:${r * rowH}px;width:${cell}px;height:${cell}px`}
      onClick=${(e) => { if (lp.current?.fired) { lp.current = null; return; } onTap(i, e); }}
      onTouchStart=${(e) => cellTouchStart(e, it)} onTouchMove=${cellTouchMove} onTouchEnd=${cellTouchEnd}
      onContextMenu=${(e) => { e.preventDefault(); onLongPress?.(it, { x: e.clientX, y: e.clientY }); }}>
      <img src=${thumbUrl(it.id, it.v)} loading="lazy" decoding="async" alt="" onLoad=${(e) => e.target.classList.add('ok')} />
      ${it.k === 'video' && showDur && html`<span class="dur">${fmtDur(it.d)}</span>`}
      ${it.k === 'gif' && html`<span class="dur">GIF</span>`}
      ${it.k === 'live' && html`<span class="badge"><${Icon} n="live" /></span>`}
      ${it.f ? html`<span class="fav"><${Icon} n="heartf" /></span>` : null}
      ${selecting && html`<span class="sel">${sel && html`<${Icon} n="check" />`}</span>`}
    </div>`);
  }
  return html`<div ref=${gridRef} class="grid" style=${`height:${rows * rowH}px`}
    onTouchStart=${onTouchStart} onTouchMove=${onTouchMove} onTouchEnd=${onTouchEnd} onTouchCancel=${onTouchEnd}>${out}</div>`;
}

// pinch to change column count
function usePinchZoom(scrollerRef, cols, setCols, items) {
  useEffect(() => {
    const sc = scrollerRef.current; if (!sc) return;
    let base = null;
    const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const ts = (e) => { if (e.touches.length === 2) base = dist(e.touches); };
    const tm = (e) => {
      if (base == null || e.touches.length !== 2) return;
      e.preventDefault();
      const r = dist(e.touches) / base;
      const idx = ZOOMS.indexOf(cols);
      if (r > 1.3 && idx > 0) { base = dist(e.touches); setCols(ZOOMS[idx - 1]); }
      else if (r < 0.75 && idx < ZOOMS.length - 1) { base = dist(e.touches); setCols(ZOOMS[idx + 1]); }
    };
    const te = (e) => { if (e.touches.length < 2) base = null; };
    sc.addEventListener('touchstart', ts, { passive: true });
    sc.addEventListener('touchmove', tm, { passive: false });
    sc.addEventListener('touchend', te);
    return () => { sc.removeEventListener('touchstart', ts); sc.removeEventListener('touchmove', tm); sc.removeEventListener('touchend', te); };
  }, [cols, items]);
}

function useCols(key, width) {
  const def = width >= 700 ? 7 : width >= 440 ? 5 : 3;
  const [cols, setColsState] = useState(() => ls.get(`cols.${key}`, null) || def);
  const setCols = (c) => { setColsState(c); ls.set(`cols.${key}`, c); };
  return [ZOOMS.includes(cols) ? cols : def, setCols];
}

// ---------- shared grid page ----------
export function GridPage({ scope, title, subtitle, back, newestAtBottom = false, menuItems, emptyTitle = 'No Photos or Videos', emptyText, header, years, trash, active, toolbarExtra, extraActions }) {
  const nav = usePane();
  const settings = useStore(app, (s) => s.settings);
  const scrollerRef = useRef();
  const [items, setItems] = useState(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState(new Set());
  const [cols, setCols] = useCols(scope.split(':')[0], nav.width);
  const [mode, setMode] = useState('all');
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState(() => ls.get(`sort.${scope}`, null));
  const [visIdx, setVisIdx] = useState(0);
  const anchorRef = useRef(null);
  const didScroll = useRef(false);

  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams({ scope, order: newestAtBottom ? 'asc' : (sort?.order || 'desc') });
      if (sort?.by) q.set('sort', sort.by);
      if (filter) q.set('kind', filter);
      const r = await get(`media?${q}`);
      setItems(r.items);
    } catch (e) { if (e.status !== 403) toastErr(e); setItems((x) => x || []); }
  }, [scope, filter, sort?.by, sort?.order, newestAtBottom]);

  useEffect(() => { load(); }, [load]);
  useBus('media-changed', () => load(), [load]);

  // start at the newest (bottom) like Photos
  useEffect(() => {
    if (!items || didScroll.current || !scrollerRef.current) return;
    didScroll.current = true;
    if (newestAtBottom) requestAnimationFrame(() => { scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight; });
  }, [items]);

  // keep the same item in view across zoom changes
  const changeCols = (c) => {
    const sc = scrollerRef.current;
    anchorRef.current = visIdx;
    setCols(c);
    requestAnimationFrame(() => {
      const cell = (nav.width - GAP * (c - 1)) / c;
      const grid = sc.querySelector('.grid');
      if (grid && anchorRef.current != null) sc.scrollTop = grid.offsetTop + Math.floor(anchorRef.current / c) * (cell + GAP) - 100;
    });
  };
  usePinchZoom(scrollerRef, cols, changeCols, items);

  useEffect(() => { nav.setSelecting(selecting); return () => nav.setSelecting(false); }, [selecting]);
  useEffect(() => { if (!active && selecting) { /* keep */ } }, [active]);

  const open = (i, e) => {
    const it = items[i];
    if (selecting) {
      const n = new Set(selected);
      if (e?.shiftKey && selected.size) {
        const lastIdx = items.findIndex((x) => selected.has(x.id));
        const [a, b] = lastIdx < i ? [lastIdx, i] : [i, lastIdx];
        for (let k = a; k <= b; k++) n.add(items[k].id);
      } else n.has(it.id) ? n.delete(it.id) : n.add(it.id);
      setSelected(n); return;
    }
    nav.openViewer({ items, index: i, scope, trash });
  };
  const longPress = (it, anchor) => {
    if (trash) return;
    itemMenu(anchor, [it.id], { scope, fav: it.f, isVideo: it.k === 'video', onSelect: () => { setSelecting(true); setSelected(new Set([it.id])); } });
  };
  const exitSelect = () => { setSelecting(false); setSelected(new Set()); };
  const ids = [...selected];
  const selItems = (items || []).filter((x) => selected.has(x.id));

  const sub = useMemo(() => {
    if (subtitle !== undefined) return subtitle;
    if (!items?.length) return '';
    const it = items[clamp(visIdx, 0, items.length - 1)];
    const t = (sort?.by || settings['library.sort']) === 'taken' ? it.t : it.a;
    const d = new Date(t);
    return `${monthName(d.getMonth())} ${d.getFullYear()}`;
  }, [visIdx, items, subtitle]);

  const counts = useMemo(() => {
    if (!items) return '';
    const v = items.filter((x) => x.k === 'video').length; const p = items.length - v;
    return [p && `${p.toLocaleString()} ${p === 1 ? 'Photo' : 'Photos'}`, v && `${v.toLocaleString()} ${v === 1 ? 'Video' : 'Videos'}`].filter(Boolean).join(', ');
  }, [items]);

  const moreMenu = (e) => menu(e.currentTarget, [
    { title: 'Sort By' },
    ...[['added', 'Date Added'], ['taken', 'Date Taken'], ['name', 'Name'], ['size', 'File Size'], ['duration', 'Duration']].map(([k, l]) => ({
      label: l, checked: (sort?.by || settings['library.sort']) === k,
      onClick: () => { const s = { by: k, order: sort?.order || 'desc' }; setSort(s); ls.set(`sort.${scope}`, s); },
    })),
    !newestAtBottom && { label: (sort?.order || 'desc') === 'desc' ? 'Newest First' : 'Oldest First', icon: 'sort', onClick: () => { const s = { by: sort?.by, order: (sort?.order || 'desc') === 'desc' ? 'asc' : 'desc' }; setSort(s); ls.set(`sort.${scope}`, s); } },
    { sep: true }, { title: 'Show' },
    ...[['', 'All Items'], ['image', 'Photos'], ['video', 'Videos'], ['gif', 'GIFs'], ['live', 'Live Photos']].map(([k, l]) => ({ label: l, checked: filter === k, onClick: () => setFilter(k) })),
    { sep: true },
    { label: 'Zoom In', icon: 'plus', disabled: cols === ZOOMS[0], onClick: () => changeCols(ZOOMS[Math.max(0, ZOOMS.indexOf(cols) - 1)]) },
    { label: 'Zoom Out', icon: 'minus', disabled: cols === ZOOMS[ZOOMS.length - 1], onClick: () => changeCols(ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS.indexOf(cols) + 1)]) },
    items?.length && { label: 'Slideshow', icon: 'slideshow', onClick: () => nav.openViewer({ items, index: 0, scope, slideshow: true }) },
    ...(menuItems ? [{ sep: true }, ...menuItems({ items, reload: load })] : []),
  ]);

  // years / months cards (library only)
  const groups = useMemo(() => {
    if (!years || !items || mode === 'all') return null;
    const key = (sort?.by || settings['library.sort']) === 'taken' ? 't' : 'a';
    const map = new Map();
    items.forEach((it, i) => {
      const d = new Date(it[key]);
      const k = mode === 'years' ? `${d.getFullYear()}` : `${d.getFullYear()}-${d.getMonth()}`;
      if (!map.has(k)) map.set(k, { k, first: i, count: 0, cover: it, label: mode === 'years' ? `${d.getFullYear()}` : `${monthName(d.getMonth())}`, sub: mode === 'years' ? '' : `${d.getFullYear()}` });
      const g = map.get(k); g.count++; if (g.count % 7 === 3) g.cover = it;
    });
    return [...map.values()];
  }, [items, mode, years]);

  const jumpTo = (idx) => {
    setMode('all');
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const sc = scrollerRef.current; const grid = sc?.querySelector('.grid');
      if (!grid) return;
      const cell = (nav.width - GAP * (cols - 1)) / cols;
      sc.scrollTop = grid.offsetTop + Math.floor(idx / cols) * (cell + GAP) - 110;
    }));
  };

  const topPad = 84;
  return html`<div style="position:absolute;inset:0">
    <div ref=${scrollerRef} class="scroller gridscroll" tabindex="-1" style=${`padding-bottom:${selecting ? 90 : 120}px`}>
      <div style="height:calc(var(--safe-t) + var(--header-h) + 3px)" />
      ${header}
      ${!items ? html`<${Spinner} />` : !items.length ? html`<${Empty} title=${emptyTitle} text=${emptyText} />` : groups ? html`
        <div class="cards" style=${`grid-template-columns:repeat(${nav.width > 700 ? 3 : nav.width > 440 ? 2 : 1},1fr)`}>
          ${groups.map((g) => html`<button class="mcard pressable" onClick=${() => (mode === 'years' ? setMode('months') : jumpTo(g.first))}>
            <img src=${thumbUrl(g.cover.id, g.cover.v)} loading="lazy" alt="" />
            <div class="cap">${g.label}<small>${g.sub ? `${g.sub} · ` : ''}${g.count.toLocaleString()} items</small></div></button>`)}
        </div>`
      : html`<${MediaGrid} items=${items} cols=${cols} scrollerRef=${scrollerRef} selecting=${selecting} selected=${selected}
          onTap=${open} onLongPress=${longPress} onDragSelect=${setSelected} topPad=${topPad} onVisible=${setVisIdx} />
        <div class="grid-footer"><b>${counts}</b>${filter ? 'Filtered' : ''}</div>`}
    </div>
    <div class="topfade" />
    ${!selecting ? html`<${NavBar} title=${title} subtitle=${sub} back=${back} onBack=${nav.pop} compact=${!!back}
        actions=${html`
          ${extraActions}
          ${items?.length > 0 && html`<${GBtn} label="Select" onClick=${() => setSelecting(true)} />`}
          ${nav.index !== undefined && !back && html`<${SplitBtn} />`}
          <${GBtn} icon="more" onClick=${moreMenu} />`} />`
      : html`<${NavBar} title=${selected.size ? `${selected.size} Selected` : 'Select Items'} compact
        actions=${html`<${GBtn} label=${selected.size === items.length ? 'Deselect All' : 'Select All'} onClick=${() => setSelected(selected.size === items.length ? new Set() : new Set(items.map((x) => x.id)))} />
          <${GBtn} icon="x" onClick=${exitSelect} />`} />`}
    ${years && !selecting && items?.length > 0 && html`<div class="float-seg">
      <div><${Seg} value=${mode} onChange=${setMode} options=${[['years', 'Years'], ['months', 'Months'], ['all', 'All']]} /></div></div>`}
    ${selecting && html`<div class="seltools">
      ${trash ? html`
        <${GBtn} label="Delete" danger disabled=${!ids.length} onClick=${async () => { if (await deleteForever(ids)) exitSelect(); }} />
        <span class="count glass">${ids.length} Selected</span>
        <${GBtn} label="Recover" disabled=${!ids.length} onClick=${async () => { await restoreItems(ids); exitSelect(); }} />`
      : html`
        <${GBtn} icon="share" disabled=${!ids.length} onClick=${() => shareItems(ids)} />
        <div class="gcap glass">
          <button aria-label="Favorite" disabled=${!ids.length} onClick=${() => setFavorite(ids, !selItems.every((x) => x.f))}><${Icon} n=${selItems.length && selItems.every((x) => x.f) ? 'heartf' : 'heart'} /></button>
          <button aria-label="Add to Album" disabled=${!ids.length} onClick=${() => addToAlbum(ids)}><${Icon} n="album" /></button>
          <button aria-label="People" disabled=${!ids.length} onClick=${() => setPerformers(ids)}><${Icon} n="person" /></button>
          <button aria-label="More" disabled=${!ids.length} onClick=${(e) => itemMenu(e.currentTarget, ids, { scope, fav: selItems.every((x) => x.f), isVideo: selItems.some((x) => x.k === 'video') })}><${Icon} n="more" /></button>
        </div>
        <${GBtn} icon="trash" danger disabled=${!ids.length} onClick=${async () => { if (await trashItems(ids)) exitSelect(); }} />`}
    </div>`}
  </div>`;
}

// ---------- Library tab ----------
export function LibraryView({ active }) {
  const nav = usePane();
  const auth = useStore(app, (s) => s.auth);
  // the server's key may have been locked (restart) or unlocked (another device) since we last asked
  useEffect(() => { if (active) bus.emit('auth-refresh'); }, [active]);
  return html`<${GridPage} scope="all" title="Photos" newestAtBottom active=${active} header=${html`<${LockBanner} />`}
    emptyTitle="Your library is empty" emptyText=${html`<p>Back up from the Stash app on your iPhone, or drop photos and videos anywhere on this page.</p>
      <button class="big-btn" style="max-width:240px;margin:12px auto 0" onClick=${() => openImport()}>Upload Photos & Videos</button>`}
    extraActions=${html`<${GBtn} icon="search" title="Search" onClick=${() => nav.setTab('search')} /><${GBtn} icon="upload" title="Upload" onClick=${() => openImport()} />`}
    menuItems=${() => [
      { label: 'Upload Photos & Videos', icon: 'upload', onClick: () => openImport() },
      { label: 'Activity', icon: 'activity', onClick: () => openActivity(nav) },
      { label: 'Settings', icon: 'gear', onClick: () => nav.setTab('settings') },
      { label: 'Lock Now', icon: 'lock', onClick: lockApp },
    ]} />`;
}

/** why some tiles show a lock, and the one tap that opens them */
function LockBanner() {
  const auth = useStore(app, (s) => s.auth);
  const keys = useStore(e2e, (s) => s);
  const [sealed, setSealed] = useState(0);
  useEffect(() => { if (auth?.vault === 'main') get('security/report').then((r) => setSealed(r?.encryption?.endToEnd || 0)).catch(() => {}); }, [auth?.vault]);
  const needE2E = sealed > 0 && !keys.unlocked;
  if (!needE2E && !auth?.encryptionLocked) return null;
  const unlockPhone = async () => {
    if (!keys.supported) { toast(`Open https://${location.host} to see iPhone backups. Browsers only decrypt on secure pages.`); return; }
    const code = await promptBox('Unlock iPhone Backups', { message: 'Enter the recovery key from the Stash app (Settings → Encryption → Show Recovery Key). Your photos are decrypted in this browser only.', placeholder: 'XXXX-XXXX-…', ok: 'Unlock', autocapitalize: 'characters' });
    if (!code) return;
    try { await unlockE2E(code); toast('iPhone backups unlocked in this browser', 'ok'); setTimeout(() => location.reload(), 600); } catch (e) { toastErr(e); }
  };
  return html`<div class="lock-banner">
    ${needE2E && html`<div class="lock-row"><${Icon} n="lock" />
      <div><b>${sealed.toLocaleString()} items from your iPhone are end-to-end encrypted.</b><span>The server can't read them. Your recovery key opens them in this browser only.</span></div>
      <button class="pill-btn" onClick=${unlockPhone}>Unlock</button></div>`}
    ${auth?.encryptionLocked && html`<div class="lock-row warn"><${Icon} n="lock" />
      <div><b>The server restarted, so its encrypted files are locked.</b><span>Files the server saved itself (Send to Server, downloads) open again after you enter your password.</span></div>
      <button class="pill-btn" onClick=${() => bus.emit('vault-key')}>Unlock</button></div>`}
  </div>`;
}

// ---------- album / performer / tag / smart album pages ----------
export function MediaPage({ route, active }) {
  const nav = usePane();
  const [info, setInfo] = useState(null);
  const [kind, id] = String(route.scope).split(':');
  const loadInfo = () => {
    if (kind === 'album') get(`albums/${id}`).then(setInfo).catch(() => {});
    if (kind === 'performer') get(`performers/${id}`).then(setInfo).catch(() => {});
  };
  useEffect(loadInfo, [route.scope]);
  useBus('media-changed', loadInfo, [route.scope]);
  const title = info?.name || route.title;
  const trash = kind === 'trash';

  const menuItems = ({ items }) => {
    if (kind === 'album') return [
      { label: 'Add Photos…', icon: 'plus', onClick: () => openImport({ albumIds: [Number(id)] }) },
      { label: 'Rename Album', icon: 'pencil', onClick: async () => { const n = await promptBox('Rename Album', { value: title }); if (n) { await patch(`albums/${id}`, { name: n }); loadInfo(); bus.emit('collections-changed'); } } },
      { label: info?.pinned ? 'Unpin' : 'Pin to Collections', icon: 'pin', onClick: async () => { await patch(`albums/${id}`, { pinned: !info?.pinned }); loadInfo(); bus.emit('collections-changed'); } },
      { label: 'Rename All Items', icon: 'wand', onClick: () => items?.length && renameItems(items.map((x) => x.id)) },
      { label: 'Download Album', icon: 'download', onClick: () => items?.length && downloadItems(items.map((x) => x.id)) },
      { label: 'Delete Album', icon: 'trash', danger: true, onClick: async () => {
        if (!await confirmBox(`Delete “${title}”?`, 'The photos and videos stay in your library.', 'Delete Album', true)) return;
        await del(`albums/${id}`); bus.emit('collections-changed'); nav.pop();
      } },
    ];
    if (kind === 'performer') return [
      { label: 'Rename', icon: 'pencil', onClick: async () => { const n = await promptBox('Rename Person', { value: title }); if (n) { try { await patch(`performers/${id}`, { name: n }); loadInfo(); bus.emit('collections-changed'); } catch (e) { toastErr(e); } } } },
      { label: 'Merge Into…', icon: 'people', onClick: async () => {
        const list = (await get('performers')).filter((p) => String(p.id) !== String(id));
        menu(null, list.slice(0, 40).map((p) => ({ label: p.name, sub: `${p.count} items`, onClick: async () => {
          if (!await confirmBox(`Merge into ${p.name}?`, `All of ${title}'s media will be assigned to ${p.name}, and ${title} will be removed.`, 'Merge', true)) return;
          await post(`performers/${id}/merge`, { intoId: p.id }); bus.emit('collections-changed'); nav.pop(); toast('Merged', 'ok');
        } })), { title: 'Merge into' });
      } },
      { label: info?.pinned ? 'Unfavorite Person' : 'Favorite Person', icon: 'star', onClick: async () => { await patch(`performers/${id}`, { pinned: !info?.pinned }); loadInfo(); bus.emit('collections-changed'); } },
      { label: 'Rename All Items', icon: 'wand', onClick: () => items?.length && renameItems(items.map((x) => x.id)) },
      { label: 'Download All', icon: 'download', onClick: () => items?.length && downloadItems(items.map((x) => x.id)) },
      { label: 'Remove Person', icon: 'trash', danger: true, onClick: async () => {
        if (!await confirmBox(`Remove ${title}?`, 'Their media stays in your library; only the person is removed.', 'Remove', true)) return;
        await del(`performers/${id}`); bus.emit('collections-changed'); nav.pop();
      } },
    ];
    if (trash) return [
      { label: 'Recover All', icon: 'refresh', onClick: () => items?.length && restoreItems(items.map((x) => x.id)) },
      { label: 'Delete All', icon: 'trash', danger: true, onClick: async () => {
        if (!await confirmBox('Delete All?', 'Everything in Recently Deleted will be permanently deleted.', 'Delete All', true)) return;
        await post('trash/empty'); bus.emit('media-changed');
      } },
    ];
    if (kind === 'videos') return [{ label: 'Convert All for iPhone', icon: 'film', onClick: async () => { const r = await post('system/convert-all'); toast(`${r.count} video${r.count === 1 ? '' : 's'} queued`, 'ok'); } }];
    return [];
  };

  const trashDays = Number(app.get().settings?.['library.trashDays']) || 30;
  const sub = kind === 'performer' && info ? `${info.count} item${info.count === 1 ? '' : 's'}`
    : trash ? (trashDays >= 3650 ? 'Kept until you empty it' : `Kept for ${trashDays} days, then deleted`) : undefined;
  return html`<${GridPage} scope=${route.scope} title=${title} subtitle=${sub} back active=${active} trash=${trash} menuItems=${menuItems}
    emptyTitle=${trash ? 'No Recently Deleted Items' : kind === 'album' ? 'This Album Is Empty' : 'Nothing Here Yet'}
    emptyText=${kind === 'album' ? html`<p>Add items from your Library with Select → Add to Album, or import straight into this album.</p>
      <button class="big-btn sec" style="max-width:240px;margin:12px auto 0" onClick=${() => openImport({ albumIds: [Number(id)] })}>Import Here</button>`
      : kind === 'performer' ? html`<p>Select items anywhere and choose Set Person.</p>` : null} />`;
}
