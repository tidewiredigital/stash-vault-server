import { html, useState, useEffect, useRef, useStore, useMemo, app, cls, uid, ls, clamp, bus } from './lib.js';
import { Icon } from './icons.js';
import { GBtn } from './ui.js';
import { PaneCtx, shell, updatePane, initShell, usePane, stackOf, rootRoute } from './ctx.js';
import { LibraryView, MediaPage } from './library.js';
import { CollectionsView, FolderView, AlbumsView, PerformersView, TagsView, DuplicatesView } from './collections.js';
import { Viewer } from './viewer.js';
import { SecurityView } from './home.js';
import { OverviewView } from './overview.js';
import { ActivityView } from './activity.js';
import { SettingsView } from './settings.js';
import { SearchView } from './search.js';
import { lockApp } from './common.js';
import { ext, loadExtensions, resetExtensions, contributions } from './ext.js';

const VIEWS = {
  overview: OverviewView, security: SecurityView, library: LibraryView, collections: CollectionsView, search: SearchView,
  media: MediaPage, folder: FolderView, albums: AlbumsView, performers: PerformersView, tags: TagsView, duplicates: DuplicatesView,
  settings: SettingsView, activity: ActivityView,
};
const viewFor = (v, list) => VIEWS[v] || list.reduce((f, e) => f || e.views?.[v], null);

// navigation, grouped the way the sidebar shows it
const T = {
  overview: { id: 'overview', label: 'Overview', icon: 'gauge' },
  library: { id: 'library', label: 'Photos', short: 'Library', icon: 'library' },
  collections: { id: 'collections', label: 'Collections', short: 'Albums', icon: 'collections' },
  people: { id: 'people', label: 'People', icon: 'people' },
  tags: { id: 'tags', label: 'Tags', icon: 'tag' },
  search: { id: 'search', label: 'Search', icon: 'search' },
  activity: { id: 'activity', label: 'Activity', icon: 'activity' },
  settings: { id: 'settings', label: 'Settings', icon: 'gear' },
};
/** phones and tablets: the five destinations that matter most; the rest are reachable from them */
const BOTTOM = ['overview', 'library', 'collections', 'activity', 'settings'];

const useExtTabs = () => contributions(useStore(ext, (s) => s.list), 'tab');

export function Shell({ vault }) {
  const s = useStore(shell);
  const settings = useStore(app, (x) => x.settings);
  const ref = useRef();
  const [box, setBox] = useState({ w: innerWidth, h: innerHeight });
  useMemo(() => initShell(vault), [vault]);
  useEffect(() => { resetExtensions(); loadExtensions(); }, [vault]);

  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setBox({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);

  // big screens (a computer, a large iPad window) get a sidebar; phones and the Duo get a bottom bar
  const desktop = box.w >= 960 && box.h >= 520;
  // iPhone Duo awareness: wide (inner display) → split allowed; narrow (outer display) → single pane
  const wide = box.w >= 560;
  useEffect(() => {
    const prev = shell.get();
    if (wide === prev.wide && desktop === !!prev.desktop) return;
    const auto = settings['split.auto'] !== false;
    // a computer starts with one pane; the split remembers what you chose per layout
    if (wide && auto) shell.set({ wide, desktop, split: ls.get(desktop ? 'split.on.desk' : 'split.on', false) });
    else if (!wide) shell.set({ wide, desktop, split: false });
    else shell.set({ wide, desktop });
  }, [wide, desktop, settings['split.auto']]);

  const pref = settings['split.direction'] || 'auto';
  const dir = pref === 'auto' ? (box.w >= 600 || box.w > box.h ? 'cols' : 'rows') : pref;
  const split = s.split;

  const startDrag = (e) => {
    e.preventDefault();
    const el = e.currentTarget; el.classList.add('active');
    const rect = el.parentElement.getBoundingClientRect();
    const move = (ev) => {
      const p = ev.touches ? ev.touches[0] : ev;
      const r = dir === 'cols' ? (p.clientX - rect.left) / rect.width : (p.clientY - rect.top) / rect.height;
      shell.set({ ratio: clamp(r, 0.25, 0.75) });
    };
    const up = () => {
      el.classList.remove('active');
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('touchmove', move); removeEventListener('touchend', up);
      const r = shell.get().ratio;
      // snap close to edges → collapse to single pane
      if (r <= 0.27) shell.set({ split: false, focused: 1, ratio: 0.5 }), swapIfNeeded(1);
      else if (r >= 0.73) shell.set({ split: false, focused: 0, ratio: 0.5 });
      ls.set('split.ratio', shell.get().ratio);
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
    addEventListener('touchmove', move, { passive: false }); addEventListener('touchend', up);
  };
  const onDividerKey = (e) => {
    const step = { ArrowLeft: -0.05, ArrowUp: -0.05, ArrowRight: 0.05, ArrowDown: 0.05 }[e.key];
    if (!step) return;
    e.preventDefault();
    shell.set({ ratio: clamp(shell.get().ratio + step, 0.25, 0.75) }); ls.set('split.ratio', shell.get().ratio);
  };

  const panes = html`
    <${Pane} index=${0} solo=${!split} desktop=${desktop} style=${split ? `flex:${s.ratio} 1 0` : ''} />
    ${split && html`<div class="divider" role="separator" tabindex="0" aria-orientation=${dir === 'cols' ? 'vertical' : 'horizontal'} aria-label="Resize panes"
      aria-valuenow=${Math.round(s.ratio * 100)} aria-valuemin="25" aria-valuemax="75" onKeyDown=${onDividerKey}
      onPointerDown=${startDrag} onTouchStart=${startDrag}
      onDblClick=${() => { shell.set({ panes: [shell.get().panes[1], shell.get().panes[0]] }); }} />`}
    ${split && html`<${Pane} index=${1} desktop=${desktop} style=${`flex:${1 - s.ratio} 1 0`} />`}`;
  return html`<div ref=${ref} class=${cls('shell-root', desktop && 'desktop')}>
    <a class="skip-link" href="#main" onClick=${(e) => { e.preventDefault(); document.querySelector('.pane .page:not(.under) .scroller')?.focus(); }}>Skip to content</a>
    ${desktop && html`<${Sidebar} vault=${vault} />`}
    <main id="main" class=${cls('split', dir, desktop && 'desk-main')}>${panes}</main>
  </div>`;
}

/** switch the focused pane to a tab (a second click on the current tab goes back to its start) */
function goTab(index, t) {
  updatePane(index, (p) => (p.tab === t ? { ...p, stacks: { ...p.stacks, [t]: stackOf(p, t).slice(0, 1) } } : { ...p, tab: t, stacks: { ...p.stacks, [t]: stackOf(p, t) } }));
}

/** the computer layout's navigation: drives the focused pane */
function Sidebar({ vault }) {
  const s = useStore(shell);
  const auth = useStore(app, (x) => x.auth);
  const extTabs = useExtTabs();
  const cur = s.panes[s.focused]?.tab;
  const item = (t) => html`<button class=${cls('side-item', cur === t.id && 'on')} aria-current=${cur === t.id ? 'page' : undefined} onClick=${() => goTab(s.focused, t.id)}>
    <${Icon} n=${t.icon} /><span>${t.label}</span></button>`;
  return html`<nav class="sidebar" aria-label="Main">
    <div class="brand">
      <img class="brand-mark" src="/img/stash-icon.svg" alt="" aria-hidden="true" />
      <span class="brand-text"><b>Stash</b><small>Server${auth?.version ? ` · ${auth.version}` : ''}</small></span>
    </div>
    ${item(T.overview)}
    <div class="side-group" id="nav-lib">Library</div>
    <div role="group" aria-labelledby="nav-lib">${[T.library, T.collections, T.people, T.tags, T.search].map(item)}</div>
    <div class="side-group" id="nav-srv">Server</div>
    <div role="group" aria-labelledby="nav-srv">${[T.activity, ...extTabs, T.settings].map(item)}</div>
    <div class="side-fill" />
    ${s.wide && html`<button class="side-item quiet" aria-pressed=${!!s.split} onClick=${() => toggleSplit(s.focused)}><${Icon} n=${s.split ? 'splitoff' : 'split'} /><span>${s.split ? 'Single View' : 'Split View'}</span></button>`}
    <button class="side-item quiet" onClick=${lockApp}><${Icon} n="lock" /><span>Lock</span></button>
  </nav>`;
}

/** only real web addresses are opened (a javascript: or data: link from a saved page must do nothing) */
const isWebUrl = (u) => { try { return /^https?:$/.test(new URL(u, location.href).protocol); } catch { return false; } };

function swapIfNeeded(keep) {
  if (keep === 1) { const p = shell.get().panes; shell.set({ panes: [p[1], p[0]], focused: 0 }); }
}

export function toggleSplit(fromIndex = 0) {
  const s = shell.get();
  const key = s.desktop ? 'split.on.desk' : 'split.on'; // the choice belongs to the layout it was made in
  if (s.split) {
    if (fromIndex === 1) swapIfNeeded(1);
    shell.set({ split: false });
    ls.set(key, false);
  } else {
    shell.set({ split: true });
    ls.set(key, true);
  }
}

export function SplitBtn() {
  const nav = usePane();
  const s = useStore(shell, (x) => x.split);
  const wide = useStore(shell, (x) => x.wide);
  const desktop = useStore(shell, (x) => x.desktop);
  if ((!wide && !s) || desktop) return null; // the computer layout has it in the sidebar
  return html`<${GBtn} icon=${s ? 'splitoff' : 'split'} title=${s ? 'Single View' : 'Split View'} onClick=${() => toggleSplit(nav.index)} />`;
}

function Pane({ index, style, solo, desktop }) {
  const ps = useStore(shell, (s) => s.panes[index]);
  const extList = useStore(ext, (s) => s.list);
  const ref = useRef();
  const [size, setSize] = useState({ w: innerWidth, h: innerHeight });
  const [viewer, setViewer] = useState(null);
  const [selecting, setSelecting] = useState(false);
  const visited = useRef(new Set());

  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);

  const extTabs = contributions(extList, 'tab');
  const known = (t) => T[t] || extTabs.some((x) => x.id === t);
  // a tab from an optional feature that isn't there (any more) falls back to Overview
  const tab = known(ps.tab) ? ps.tab : 'overview';
  visited.current.add(tab);
  const nav = useMemo(() => {
    const upd = (fn) => updatePane(index, (p) => ({ ...p, stacks: { ...p.stacks, [p.tab]: fn(stackOf(p, p.tab)) } }));
    return {
      index,
      push(route) { upd((st) => [...st, { ...route, key: uid() }]); },
      pop() { upd((st) => (st.length > 1 ? st.slice(0, -1) : st)); },
      replace(route) { upd((st) => [...st.slice(0, -1), { ...route, key: uid() }]); },
      setTab(t) { goTab(index, t); },
      /** open a view as a fresh page in another tab (e.g. Overview → Recently Deleted in Library) */
      openIn(t, route) { updatePane(index, (p) => ({ ...p, tab: t, stacks: { ...p.stacks, [t]: route ? [stackOf(p, t)[0], { ...route, key: uid() }] : stackOf(p, t).slice(0, 1) } })); },
      openViewer(v) { setViewer(v); },
      closeViewer() { setViewer(null); },
      setSelecting,
      /** web links open in a new browser tab (the server has no browser of its own) */
      openUrl(url) { if (isWebUrl(url)) window.open(url, '_blank', 'noopener,noreferrer'); },
      openBeside(url) { if (isWebUrl(url)) window.open(url, '_blank', 'noopener,noreferrer'); },
      focus() { if (shell.get().focused !== index) shell.set({ focused: index }); },
    };
  }, [index]);

  const ctx = { ...nav, width: size.w, height: size.h, tab, solo, viewerOpen: !!viewer, desktop };
  const showBar = !viewer && !selecting && !desktop;
  const tabs = [...visited.current].filter(known);

  return html`<div ref=${ref} class=${cls('pane', size.w < 440 && 'narrow', desktop && 'desk', showBar && 'has-bar')} style=${style} onPointerDown=${nav.focus}>
    <${PaneCtx.Provider} value=${ctx}>
      ${tabs.map((t) => html`
        <div key=${t} class="tabhost" style=${t === tab ? '' : 'display:none'}>
          <${Stack} routes=${stackOf(ps, t)} active=${t === tab && !viewer} extList=${extList} />
        </div>`)}
      ${showBar && html`<${BottomBar} tab=${tab} nav=${nav} extTabs=${extTabs} />`}
      ${viewer && html`<${Viewer} ...${viewer} onClose=${() => setViewer(null)} />`}
    <//>
  </div>`;
}

function Stack({ routes, active, extList }) {
  const [rendered, setRendered] = useState(routes.map((r) => ({ r, state: 'idle' })));
  const prev = useRef(routes);
  const topRef = useRef();
  useEffect(() => {
    const old = prev.current; prev.current = routes;
    if (routes.length > old.length && old.every((r, i) => routes[i]?.key === r.key)) {
      setRendered(routes.map((r, i) => ({ r, state: i === routes.length - 1 ? 'enter' : 'under' })));
    } else if (routes.length < old.length && routes.every((r, i) => old[i]?.key === r.key)) {
      const leaving = old.slice(routes.length);
      setRendered([...routes.map((r) => ({ r, state: 'idle' })), ...leaving.map((r) => ({ r, state: 'leave' }))]);
      setTimeout(() => setRendered((cur) => cur.filter((x) => x.state !== 'leave')), 300);
    } else setRendered(routes.map((r) => ({ r, state: 'idle' })));
  }, [routes]);

  // interactive edge-swipe back (touch)
  const sw = useRef(null);
  const onTS = (e) => { const t = e.touches[0]; sw.current = { x: t.clientX, dx: 0, el: topRef.current }; };
  const onTM = (e) => {
    if (!sw.current?.el) return;
    const dx = Math.max(0, e.touches[0].clientX - sw.current.x);
    sw.current.dx = dx;
    sw.current.el.style.transition = 'none';
    sw.current.el.style.transform = `translateX(${dx}px)`;
  };
  const onTE = () => {
    const s = sw.current; sw.current = null;
    if (!s?.el) return;
    const w = s.el.offsetWidth;
    s.el.style.transition = 'transform .3s var(--ease)';
    if (s.dx > w * 0.33) {
      s.el.style.transform = `translateX(${w}px)`;
      setTimeout(() => { prev.current = prev.current.slice(0, -1); s.el.dispatchEvent(new CustomEvent('stash-pop', { bubbles: true })); }, 260);
    } else s.el.style.transform = '';
  };

  const topIdx = rendered.filter((x) => x.state !== 'leave').length - 1;
  // Escape goes back one page (when no sheet, menu or viewer is open)
  useEffect(() => {
    if (!active || topIdx < 1) return;
    const onKey = (e) => {
      if (e.key !== 'Escape' || document.querySelector('.overlay') || e.defaultPrevented) return;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
      topRef.current?.dispatchEvent(new CustomEvent('stash-pop', { bubbles: true }));
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [active, topIdx]);

  return html`<div class="stack">
    ${rendered.map(({ r, state }, i) => {
      const V = viewFor(r.v, extList);
      const isTop = i === topIdx;
      const hiddenUnder = i < topIdx - 1 || (i < topIdx && state === 'idle');
      return html`<div key=${r.key} ref=${isTop ? topRef : null} class=${cls('page', state === 'enter' && 'enter', state === 'leave' && 'leave', i < topIdx && state !== 'leave' && 'under')}
        style=${hiddenUnder ? 'visibility:hidden' : ''} aria-hidden=${isTop ? undefined : 'true'}>
        ${V ? html`<${V} route=${r} active=${active && isTop} isRoot=${i === 0} />` : html`<div class="empty">This page isn't available.</div>`}
      </div>`;
    })}
    ${topIdx > 0 && html`<div class="edge-swipe" onTouchStart=${onTS} onTouchMove=${onTM} onTouchEnd=${onTE} />`}
  </div>`;
}

function BottomBar({ tab, nav, extTabs }) {
  // a tab that isn't on the bar (People, Tags, Search, Downloads) highlights its closest neighbour
  const owner = { people: 'collections', tags: 'collections', search: 'library' }[tab] || (extTabs.some((t) => t.id === tab) ? 'activity' : tab);
  return html`<nav class="bottombar" aria-label="Main">
    ${BOTTOM.map((id) => { const t = T[id]; const on = owner === id; return html`<button class=${on ? 'on' : ''} aria-current=${on ? 'page' : undefined} onClick=${() => nav.setTab(id)}>
      <${Icon} n=${t.icon} /><span>${t.short || t.label}</span></button>`; })}
  </nav>`;
}

// stack pop via custom DOM event (edge swipe, Escape)
document.addEventListener('stash-pop', (e) => {
  const paneEl = e.target.closest('.pane');
  if (!paneEl) return;
  const idx = [...document.querySelectorAll('.pane')].indexOf(paneEl);
  if (idx < 0) return;
  updatePane(idx, (p) => { const st = stackOf(p, p.tab); return { ...p, stacks: { ...p.stacks, [p.tab]: st.length > 1 ? st.slice(0, -1) : st } }; });
});

export { bus, rootRoute };
