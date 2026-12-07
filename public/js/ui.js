import { html, useState, useEffect, useRef, createStore, useStore, cls, uid } from './lib.js';
import { Icon } from './icons.js';

// ---------- overlay host ----------
const overlays = createStore({ list: [] });
const toasts = createStore({ list: [] });

function openOverlay(renderFn, opts = {}) {
  const id = uid();
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  const close = (value) => {
    const cur = overlays.get().list.find((o) => o.id === id);
    if (!cur || cur.closing) return;
    overlays.set({ list: overlays.get().list.map((o) => (o.id === id ? { ...o, closing: true } : o)) });
    setTimeout(() => overlays.set({ list: overlays.get().list.filter((o) => o.id !== id) }), opts.fast ? 160 : 300);
    resolve(value);
  };
  const opener = document.activeElement;
  overlays.set({ list: [...overlays.get().list, { id, renderFn, close: (v) => { close(v); try { opener?.focus?.({ preventScroll: true }); } catch { /* gone */ } }, opts }] });
  return { close, promise };
}

// Escape closes the top-most sheet, menu or alert (alerts that need an answer close as "Cancel")
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const list = overlays.get().list.filter((o) => !o.closing);
  const top = list[list.length - 1];
  if (!top) return;
  e.preventDefault(); e.stopPropagation();
  top.close(top.opts.alert ? (top.opts.cancelValue ?? false) : undefined);
}, true);

export function OverlayHost() {
  const { list } = useStore(overlays);
  const t = useStore(toasts).list;
  return html`
    ${list.map((o) => html`<div key=${o.id} class=${cls('overlay', o.closing && 'closing')} ref=${(el) => { if (el && !el.dataset.f) { el.dataset.f = 1; setTimeout(() => { if (!el.contains(document.activeElement)) el.querySelector('input,textarea,.alert button.primary,.menu button,button:not([disabled])')?.focus({ preventScroll: true }); }, 80); } }}>
      ${!o.opts.noScrim && html`<div class="scrim" style=${o.opts.clearScrim ? 'background:transparent' : ''} onClick=${() => o.opts.dismissable !== false && o.close()} />`}
      ${o.renderFn(o.close)}
    </div>`)}
    <div class="toasts" role="status" aria-live="polite">${t.map((x) => html`<div key=${x.id} class=${cls('toast glass strong', x.kind)}>
      ${x.kind === 'err' ? html`<${Icon} n="warn" />` : x.kind === 'ok' ? html`<${Icon} n="checkc" />` : x.icon ? html`<${Icon} n=${x.icon} />` : null}
      <span>${x.text}</span></div>`)}</div>`;
}

export function toast(text, kind = 'info', ms = 2600, icon) {
  const id = uid();
  toasts.set({ list: [...toasts.get().list, { id, text, kind, icon }].slice(-3) });
  setTimeout(() => toasts.set({ list: toasts.get().list.filter((x) => x.id !== id) }), ms);
}
export const toastErr = (e) => toast(e?.message || String(e), 'err', 4000);
/** runs a menu or button action; if it fails (server error, offline), says so instead of failing silently */
export function runAction(fn) {
  try { const r = fn?.(); if (r && typeof r.catch === 'function') r.catch(toastErr); } catch (e) { toastErr(e); }
}

// ---------- alerts ----------
export function alertBox({ title, message, buttons = [{ label: 'OK', value: true, style: 'primary' }], input, vertical }) {
  return openOverlay((close) => html`<${AlertView} title=${title} message=${message} buttons=${buttons} input=${input} vertical=${vertical} close=${close} />`, { dismissable: false, fast: true, alert: true, cancelValue: input ? null : (buttons.find((b) => b.value === false || b.value === null || b.value === 0)?.value ?? false) }).promise;
}
function AlertView({ title, message, buttons, input, close, vertical }) {
  const [val, setVal] = useState(input?.value || '');
  const ref = useRef();
  useEffect(() => { if (input) setTimeout(() => { ref.current?.focus(); ref.current?.select?.(); }, 60); }, []);
  const done = (b) => close(input ? (b.value ? val : null) : b.value);
  return html`<div class="alert glass strong" role="alertdialog" aria-modal="true" aria-label=${title || message}>
    ${title && html`<h3>${title}</h3>`}
    ${message && html`<p>${message}</p>`}
    ${input && html`<input ref=${ref} class="field" type=${input.type || 'text'} placeholder=${input.placeholder || ''} value=${val} inputmode=${input.inputmode}
      autocapitalize=${input.autocapitalize || 'sentences'} autocomplete="off" onInput=${(e) => setVal(e.target.value)}
      onKeyDown=${(e) => { if (e.key === 'Enter') done(buttons.find((b) => b.style === 'primary') || buttons[buttons.length - 1]); }} />`}
    <div class=${cls('btns', (vertical || buttons.length > 2) && 'v')}>
      ${buttons.map((b) => html`<button class=${b.style || ''} onClick=${() => done(b)}>${b.label}</button>`)}
    </div></div>`;
}
export const confirmBox = (title, message, ok = 'OK', destructive = false) => alertBox({
  title, message, buttons: [{ label: 'Cancel', value: false }, { label: ok, value: true, style: destructive ? 'danger' : 'primary' }],
});
export const promptBox = (title, { message, value = '', placeholder = '', ok = 'Save', type, inputmode, autocapitalize } = {}) => alertBox({
  title, message, input: { value, placeholder, type, inputmode, autocapitalize }, buttons: [{ label: 'Cancel', value: false }, { label: ok, value: true, style: 'primary' }],
});

// ---------- popover menus ----------
export function menu(anchor, items, { title } = {}) {
  let rect;
  if (anchor?.getBoundingClientRect) rect = anchor.getBoundingClientRect();
  else if (anchor && 'x' in anchor) rect = { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y, width: 0, height: 0 };
  else rect = { left: innerWidth / 2, right: innerWidth / 2, top: innerHeight / 2, bottom: innerHeight / 2 };
  return openOverlay((close) => html`<${MenuView} rect=${rect} items=${items.filter(Boolean)} title=${title} close=${close} />`, { clearScrim: true, fast: true }).promise;
}
function MenuView({ rect, items, title, close }) {
  const ref = useRef();
  const [pos, setPos] = useState({ left: -9999, top: -9999, origin: 'top right' });
  useEffect(() => {
    const m = { width: ref.current.offsetWidth, height: ref.current.offsetHeight }; // untransformed size (menu animates from scale .4)
    const W = innerWidth; const H = innerHeight;
    let left = rect.right - m.width; let origin = 'right';
    if (left < 8) { left = Math.max(8, rect.left); origin = 'left'; }
    if (left + m.width > W - 8) left = W - 8 - m.width;
    let top = rect.bottom + 8; let v = 'top';
    if (top + m.height > H - 10) { top = Math.max(10, rect.top - m.height - 8); v = 'bottom'; }
    setPos({ left, top, origin: `${v} ${origin}` });
  }, []);
  return html`<div ref=${ref} class="menu glass strong" role="menu" aria-label=${title || 'Menu'} style=${`left:${pos.left}px;top:${pos.top}px;transform-origin:${pos.origin}`}>
    ${title && html`<div class="mtitle">${title}</div>`}
    ${items.map((it, i) => (it.sep ? html`<hr key=${i} />` : it.title ? html`<div class="mtitle" key=${i}>${it.title}</div>` : html`
      <button key=${i} role=${it.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'} aria-checked=${it.checked !== undefined ? !!it.checked : undefined} class=${cls(it.danger && 'danger', it.checked && 'on')} disabled=${it.disabled} style=${it.disabled ? 'opacity:.4' : ''}
        onClick=${() => { close(); setTimeout(() => runAction(it.onClick), 10); }}>
        ${it.checked !== undefined && html`<span class="chk">✓</span>`}
        <span style="flex:1;min-width:0">${it.label}${it.sub && html`<div class="small muted">${it.sub}</div>`}</span>
        ${it.icon && html`<${Icon} n=${it.icon} />`}
      </button>`))}
  </div>`;
}

// ---------- sheets ----------
export function sheet(renderFn, opts = {}) {
  return openOverlay((close) => renderFn(close), opts).promise;
}

export function Sheet({ title, left, right, full, children, close, glass = true, noGrab }) {
  const ref = useRef();
  const drag = useRef(null);
  const onStart = (e) => {
    const t = e.touches ? e.touches[0] : e;
    drag.current = { y: t.clientY, dy: 0 };
  };
  const onMove = (e) => {
    if (!drag.current) return;
    const t = e.touches ? e.touches[0] : e;
    drag.current.dy = Math.max(0, t.clientY - drag.current.y);
    ref.current.style.transform = `translateY(${drag.current.dy}px)`;
    ref.current.style.transition = 'none';
  };
  const onEnd = () => {
    if (!drag.current) return;
    const { dy } = drag.current; drag.current = null;
    ref.current.style.transition = 'transform .35s var(--spring)';
    if (dy > 120) close?.(); else ref.current.style.transform = '';
  };
  return html`<div ref=${ref} class=${cls('sheet', glass && 'glass strong', full && 'full')} role="dialog" aria-modal="true" aria-label=${typeof title === 'string' ? title : undefined}>
    <div onTouchStart=${onStart} onTouchMove=${onMove} onTouchEnd=${onEnd}>
      ${!noGrab && html`<div class="grab" />`}
      <div class="shead">
        <div style="min-width:44px">${left !== undefined ? left : html`<button class="gbtn icon glass" aria-label="Close" onClick=${() => close?.()}><${Icon} n="x" /></button>`}</div>
        <div class="stitle">${title}</div>
        <div style="min-width:44px;display:flex;justify-content:flex-end">${right}</div>
      </div>
    </div>
    <div class="sbody">${children}</div>
  </div>`;
}

// ---------- primitives ----------
const ICON_LABEL = { more: 'More', x: 'Close', plus: 'Add', back: 'Back', search: 'Search', share: 'Share', trash: 'Delete', refresh: 'Refresh', sort: 'Sort', activity: 'Activity',
  split: 'Split View', splitoff: 'Single View', info: 'Info', heart: 'Favorite', heartf: 'Unfavorite', download: 'Download', filter: 'Filter', gear: 'Settings', lock: 'Lock' };
export const GBtn = ({ icon, label, onClick, class: c = '', title, disabled, tint, danger, refEl }) => html`
  <button ref=${refEl} class=${cls('gbtn glass', !label && 'icon', tint && 'tint', danger && 'danger', c)} title=${title || (!label ? ICON_LABEL[icon] : undefined)} aria-label=${label ? undefined : title || ICON_LABEL[icon] || icon} disabled=${disabled}
    onClick=${(e) => { e.stopPropagation(); onClick?.(e); }}>${icon && html`<${Icon} n=${icon} />`}${label && html`<span>${label}</span>`}</button>`;

export const Toggle = ({ on, onChange, disabled, label }) => html`
  <button class=${cls('switch', on && 'on')} role="switch" aria-checked=${!!on} aria-label=${label} style=${disabled ? 'opacity:.4' : ''} disabled=${disabled} onClick=${(e) => { e.stopPropagation(); onChange?.(!on); }} />`;

export function Row({ icon, color = 'var(--tint)', label, sub, value, onClick, chevron, danger, tint, children, check }) {
  return html`<button class=${cls('row', onClick && 'tap', icon && 'ico', danger && 'danger', tint && 'tint')} onClick=${onClick} style=${onClick ? '' : 'cursor:default'}>
    ${icon && html`<span class="ricon" style=${`background:${color}`}><${Icon} n=${icon} /></span>`}
    <span class="rmain"><div class="rlabel">${label}</div>${sub && html`<div class="rsub">${sub}</div>`}</span>
    ${value !== undefined && value !== null && html`<span class="rval">${value}</span>`}
    ${children}
    ${check && html`<span class="check"><${Icon} n="check" /></span>`}
    ${(chevron || (onClick && chevron !== false && !children && !check && value === undefined)) && html`<span class="chev"><${Icon} n="chev" /></span>`}
  </button>`;
}
export const List = ({ head, foot, children, style }) => html`<section class="list-sec">
  ${head && html`<div class="list-head">${head}</div>`}
  <div class="list" style=${style}>${children}</div>
  ${foot && html`<div class="list-foot">${foot}</div>`}</section>`;

export function Seg({ options, value, onChange, class: c = '' }) {
  const ref = useRef();
  const [lens, setLens] = useState(null);
  useEffect(() => {
    const box = ref.current; if (!box) return;
    const measure = () => { const el = box.querySelector(`[data-v="${value}"]`); if (el) setLens((c) => (c && c.left === el.offsetLeft && c.width === el.offsetWidth ? c : { left: el.offsetLeft, width: el.offsetWidth })); };
    measure();
    const ro = new ResizeObserver(measure); ro.observe(box);
    return () => ro.disconnect();
  }, [value, options.length]);
  return html`<div ref=${ref} class=${cls('seg glass', c)} role="group">
    ${lens && html`<span class="lens" style=${`left:${lens.left}px;width:${lens.width}px`} />`}
    ${options.map(([v, l]) => html`<button data-v=${v} aria-pressed=${value === v} onClick=${() => onChange(v)} class=${value === v ? 'on' : ''}>${l}</button>`)}
  </div>`;
}

export const Spinner = () => html`<div class="center-spin" role="status" aria-label="Loading"><span class="spin" /></div>`;

export function NavBar({ title, subtitle, back, onBack, actions, center, compact, hideTitle }) {
  return html`<header class=${cls('navbar', center && 'center', compact && 'compact', back && 'has-back', hideTitle && 'title-hidden')}>
    ${back && html`<${GBtn} icon="back" title="Back" onClick=${onBack} />`}
    <div class="titles">${title && html`<h1 class="title">${title}</h1>`}${subtitle && html`<div class="subtitle">${subtitle}</div>`}</div>
    <div class="actions">${actions}</div>
  </header>`;
}

export function Empty({ icon = 'photo', title, text, children }) {
  return html`<div class="empty"><${Icon} n=${icon} /><b>${title}</b>${text}${children && html`<div class="mt">${children}</div>`}</div>`;
}

/** Long-press helper: returns handlers to spread on an element */
export function longPress(cb, ms = 450) {
  let t = null; let start = null; let fired = false;
  return {
    onTouchStart: (e) => { fired = false; const p = e.touches[0]; start = { x: p.clientX, y: p.clientY }; t = setTimeout(() => { fired = true; cb(start, e); }, ms); },
    onTouchMove: (e) => { if (!start) return; const p = e.touches[0]; if (Math.hypot(p.clientX - start.x, p.clientY - start.y) > 10) clearTimeout(t); },
    onTouchEnd: (e) => { clearTimeout(t); if (fired) { e.preventDefault(); } },
    onContextMenu: (e) => { e.preventDefault(); if (!fired) cb({ x: e.clientX, y: e.clientY }, e); },
    wasFired: () => fired,
  };
}
