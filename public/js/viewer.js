import { createPortal } from 'preact';
import { html, useState, useEffect, useRef, useStore, useMemo, app, get, patch, post, bus, useBus, cls, thumbUrl, fmtDur, fmtSize, fmtDay, fmtTime, clamp, uid } from './lib.js';
import { Icon } from './icons.js';
import { GBtn, menu, toast, toastErr, promptBox } from './ui.js';
import { usePane } from './ctx.js';
import { itemMenu, shareItems, trashItems, restoreItems, deleteForever, setFavorite, setPerformers, editTags, convertItems, addToAlbum } from './actions.js';

const isMedia = (it) => it.k === 'video';

export function Viewer({ items: initial, index, scope, trash, slideshow: startShow, onClose, web, onSaveWeb }) {
  const nav = usePane();
  const [items, setItems] = useState(initial);
  const [idx, setIdx] = useState(index);
  const [ui, setUi] = useState(true);
  const [info, setInfo] = useState(false);
  const [detail, setDetail] = useState(null);
  const [show, setShow] = useState(!!startShow);
  const [liveOn, setLiveOn] = useState(false);
  const root = useRef();
  const track = useRef();
  const g = useRef({});
  const zoom = useRef({ s: 1, tx: 0, ty: 0 });
  const item = items[idx];
  const W = nav.width; const H = nav.height;

  useEffect(() => { if (show) setUi(false); }, [show]);
  useEffect(() => { if (!items.length) onClose(); }, [items.length]);

  // load details for info panel / title
  useEffect(() => {
    if (!item) return;
    let off = false;
    setDetail(null);
    zoom.current = { s: 1, tx: 0, ty: 0 };
    if (item.web) return;
    get(`media/${item.id}`).then((d) => { if (!off) setDetail(d); }).catch(() => {});
    zoom.current = { s: 1, tx: 0, ty: 0 };
    applyZoom();
    // preload neighbours
    for (const j of [idx + 1, idx - 1]) { const n = items[j]; if (n && n.k !== 'video') { const im = new Image(); im.src = `/api/media/${n.id}/display`; } }
    return () => { off = true; };
  }, [item?.id]);
  useBus('media-changed', () => { if (item && !item.web) get(`media/${item.id}`).then(setDetail).catch(() => {}); }, [item?.id]);
  useBus('lock', () => root.current?.querySelectorAll('video').forEach((v) => v.pause()));

  // slideshow
  useEffect(() => {
    if (!show || !item) return;
    if (item.k === 'video') return; // advance on ended
    const t = setTimeout(() => next(true), 4000);
    return () => clearTimeout(t);
  }, [show, idx]);
  const next = (loop) => setIdx((i) => (i < items.length - 1 ? i + 1 : loop ? 0 : i));
  const prev = () => setIdx((i) => Math.max(0, i - 1));

  // keyboard
  useEffect(() => {
    const k = (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if (e.key === 'ArrowRight') next(); else if (e.key === 'ArrowLeft') prev(); else if (e.key === 'Escape') onClose();
      else if (item?.web) { /* no library actions for web videos */ } else if (e.key === 'i') setInfo((x) => !x); else if (e.key === 'f') toggleFav();
    };
    addEventListener('keydown', k); return () => removeEventListener('keydown', k);
  });

  // ---------- zoom helpers ----------
  const fit = (it) => {
    const w = it?.w || W; const h = it?.h || H;
    const f = Math.min(W / w, H / h);
    const bw = w * f; const bh = h * f;
    return { left: (W - bw) / 2, top: (H - bh) / 2, w: bw, h: bh };
  };
  const box = fit(item);
  const clampZoom = (z) => {
    const Z = box.w * z.s; const Zh = box.h * z.s;
    z.tx = Z <= W ? W / 2 - box.left - Z / 2 : clamp(z.tx, W - box.left - Z, -box.left);
    z.ty = Zh <= H ? H / 2 - box.top - Zh / 2 : clamp(z.ty, H - box.top - Zh, -box.top);
    if (z.s <= 1.001) { z.s = 1; z.tx = 0; z.ty = 0; }
  };
  function applyZoom(anim) {
    const el = root.current?.querySelector('.slide.cur .media');
    if (!el) return;
    const z = zoom.current;
    el.style.transition = anim ? 'transform .3s var(--spring)' : 'none';
    el.style.transform = `translate(${z.tx}px,${z.ty}px) scale(${z.s})`;
  }
  const zoomAt = (px, py, s, anim) => {
    const z = zoom.current;
    const cx = (px - box.left - z.tx) / z.s; const cy = (py - box.top - z.ty) / z.s;
    z.s = clamp(s, 1, 8);
    z.tx = px - box.left - cx * z.s; z.ty = py - box.top - cy * z.s;
    clampZoom(z); applyZoom(anim);
  };
  const setTrack = (dx, anim) => {
    if (!track.current) return;
    track.current.style.transition = anim ? 'transform .38s var(--spring)' : 'none';
    track.current.style.transform = `translateX(${dx}px)`;
  };
  const setDismiss = (dy, anim) => {
    const el = root.current?.querySelector('.slide.cur');
    if (!el) return;
    const s = 1 - Math.min(0.35, Math.abs(dy) / H * 0.6);
    el.style.transition = anim ? 'transform .3s var(--spring)' : 'none';
    el.style.transform = dy ? `translate(${g.current.dx2 || 0}px,${dy}px) scale(${s})` : '';
    root.current.style.background = dy ? `rgba(0,0,0,${1 - Math.min(1, Math.abs(dy) / (H * 0.6))})` : '';
  };

  // ---------- gestures ----------
  const pos = (t) => { const r = root.current.getBoundingClientRect(); return { x: t.clientX - r.left, y: t.clientY - r.top }; };
  const onTS = (e) => {
    if (e.target.closest('.chrome, .infopanel, .vctl')) return;
    const st = g.current;
    if (e.touches.length === 2) {
      const a = pos(e.touches[0]); const b = pos(e.touches[1]);
      st.mode = 'pinch'; st.d0 = Math.hypot(a.x - b.x, a.y - b.y); st.s0 = zoom.current.s;
      clearTimeout(st.lpT); return;
    }
    const p = pos(e.touches[0]);
    Object.assign(st, { mode: null, x0: p.x, y0: p.y, x: p.x, y: p.y, t0: Date.now(), tx0: zoom.current.tx, ty0: zoom.current.ty, moved: false });
    if (item?.k === 'live' && !info) st.lpT = setTimeout(() => { st.mode = 'live'; setLiveOn(true); }, 450);
  };
  const onTM = (e) => {
    const st = g.current;
    if (e.target.closest('.infopanel, .vctl')) return;
    if (st.mode === 'pinch' && e.touches.length === 2) {
      if (item?.k === 'video') return;
      const a = pos(e.touches[0]); const b = pos(e.touches[1]);
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, st.s0 * (d / st.d0));
      return;
    }
    if (e.touches.length !== 1 || st.x0 == null) return;
    const p = pos(e.touches[0]);
    const dx = p.x - st.x0; const dy = p.y - st.y0;
    if (Math.hypot(dx, dy) > 8) { st.moved = true; clearTimeout(st.lpT); }
    if (st.mode === 'live') return;
    if (!st.mode && st.moved) {
      if (zoom.current.s > 1) st.mode = 'pan';
      else if (Math.abs(dx) > Math.abs(dy)) st.mode = 'swipe';
      else st.mode = dy > 0 ? 'dismiss' : 'up';
    }
    if (st.mode === 'pan') {
      zoom.current.tx = st.tx0 + dx; zoom.current.ty = st.ty0 + dy;
      const z = { ...zoom.current }; clampZoom(z);
      // allow swipe to next when pushing past the edge
      if (Math.abs(z.tx - zoom.current.tx) > 60 && Math.abs(dx) > Math.abs(dy)) { st.mode = 'swipe'; st.x0 = p.x; zoom.current = { s: 1, tx: 0, ty: 0 }; applyZoom(true); return; }
      Object.assign(zoom.current, z); applyZoom();
    } else if (st.mode === 'swipe') {
      const edge = (idx === 0 && dx > 0) || (idx === items.length - 1 && dx < 0);
      setTrack(edge ? dx / 3 : dx);
    } else if (st.mode === 'dismiss') {
      g.current.dx2 = dx * 0.5;
      setDismiss(dy);
    }
    st.x = p.x; st.y = p.y;
  };
  const onTE = (e) => {
    const st = g.current;
    clearTimeout(st.lpT);
    if (st.mode === 'live') { setLiveOn(false); st.mode = null; st.x0 = null; return; }
    if (st.mode === 'pinch') {
      if (e.touches.length === 0) { st.mode = null; const z = zoom.current; clampZoom(z); applyZoom(true); }
      return;
    }
    const dx = st.x - st.x0; const dy = st.y - st.y0;
    const dt = Date.now() - st.t0;
    if (st.mode === 'swipe') {
      const fast = Math.abs(dx) / dt > 0.4;
      if ((dx < -W * 0.25 || (fast && dx < -30)) && idx < items.length - 1) { setTrack(-W, true); setTimeout(() => { setTrack(0); setIdx(idx + 1); }, 300); }
      else if ((dx > W * 0.25 || (fast && dx > 30)) && idx > 0) { setTrack(W, true); setTimeout(() => { setTrack(0); setIdx(idx - 1); }, 300); }
      else setTrack(0, true);
    } else if (st.mode === 'dismiss') {
      if (dy > H * 0.18 || (dy > 40 && dy / dt > 0.5)) onClose();
      else { g.current.dx2 = 0; setDismiss(0, true); }
    } else if (st.mode === 'up') {
      if (dy < -50 && !item?.web) setInfo(true);
    } else if (!st.moved && st.x0 != null) tap(st.x, st.y);
    st.mode = null; st.x0 = null;
  };
  const lastTap = useRef(0);
  const tapT = useRef();
  const tap = (x, y) => {
    const now = Date.now();
    if (now - lastTap.current < 280) {
      clearTimeout(tapT.current); lastTap.current = 0;
      if (item?.k === 'video') return;
      if (zoom.current.s > 1) { zoom.current = { s: 1, tx: 0, ty: 0 }; applyZoom(true); } else zoomAt(x, y, 2.6, true);
      return;
    }
    lastTap.current = now;
    tapT.current = setTimeout(() => {
      if (info) { setInfo(false); return; }
      if (show) { setShow(false); setUi(true); return; }
      setUi((u) => !u);
    }, 260);
  };
  const onClick = (e) => { // mouse
    if (e.sourceCapabilities?.firesTouchEvents || matchMedia('(pointer: coarse)').matches) return;
    if (e.target.closest('.chrome, .infopanel, .vctl')) return;
    const p = pos(e); tap(p.x, p.y);
  };
  const onWheel = (e) => {
    if (item?.k === 'video') return;
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); const p = pos(e); zoomAt(p.x, p.y, zoom.current.s * (e.deltaY < 0 ? 1.15 : 0.87)); }
  };

  // ---------- actions ----------
  const toggleFav = async () => {
    const on = !item.f;
    setItems((l) => l.map((x) => (x.id === item.id ? { ...x, f: on ? 1 : 0 } : x)));
    await setFavorite([item.id], on);
  };
  const removeCurrent = () => {
    setItems((l) => { const n = l.filter((x) => x.id !== item.id); return n; });
    setIdx((i) => Math.min(i, items.length - 2));
  };
  const doTrash = async () => { if (await trashItems([item.id])) removeCurrent(); };
  const more = (e) => itemMenu(e.currentTarget, [item.id], {
    scope, fav: item.f, isVideo: item.k === 'video' && detail && detail.playable !== 1 && !detail.has_copy,
    extra: [{ label: 'Slideshow', icon: 'slideshow', onClick: () => { setShow(true); } }, { sep: true }],
  });

  const when = item && !item.web ? (item.t || item.a) : 0;
  const webHost = (() => { try { return new URL(item?.web?.page || item?.web?.src).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  const darkBg = !ui || show || app.get().theme === 'dark';
  return html`<div ref=${root} role="dialog" aria-label="Viewer" class=${cls('viewer', darkBg && 'dark', !ui && 'immersive', 'on-media')}
    onTouchStart=${onTS} onTouchMove=${onTM} onTouchEnd=${onTE} onTouchCancel=${onTE} onClick=${onClick} onWheel=${onWheel}>
    <div ref=${track} class="track">
      ${[idx - 1, idx, idx + 1].map((j) => items[j] && html`<${Slide} key=${items[j].id} it=${items[j]} offset=${(j - idx) * W} cur=${j === idx}
        box=${fit(items[j])} ui=${ui} liveOn=${j === idx && liveOn} onEnded=${() => show && next(true)} />`)}
    </div>
    ${item?.k === 'live' && ui && html`<div class="live-badge glass chrome"><${Icon} n="live" /> LIVE</div>`}
    <div class="vtop chrome">
      <${GBtn} icon="back" onClick=${onClose} />
      ${web ? html`<div class="vt"><b style="max-width:60vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${item?.web?.title || 'Video'}</b><small>${webHost}${items.length > 1 ? ` · ${idx + 1} of ${items.length}` : ''}</small></div>
        <span style="width:44px" />`
      : html`<div class="vt"><b>${fmtDay(when)}</b><small>${when ? fmtTime(when) : ''}</small></div>
      ${trash ? html`<span style="width:44px" />` : html`<${GBtn} icon="more" onClick=${more} />`}`}
    </div>
    ${show && html`<div class="slideshow-hud"><${GBtn} label="Stop" onClick=${(e) => { e.stopPropagation(); setShow(false); setUi(true); }} /></div>`}
    <div class="vctl-host chrome" style="position:absolute;left:max(12px,var(--safe-l));right:max(12px,var(--safe-r));bottom:calc(var(--bot) + 44px * var(--u) + 12px);z-index:6" />
    <div class="vbot chrome">
      ${web ? html`<div class="row3" style="justify-content:center">
          <${GBtn} icon="download" label="Save to Library" onClick=${() => onSaveWeb?.(item)} />
        </div>` : trash ? html`<div class="row3">
          <${GBtn} label="Delete" danger onClick=${async () => { if (await deleteForever([item.id])) removeCurrent(); }} />
          <${GBtn} label="Recover" onClick=${async () => { await restoreItems([item.id]); removeCurrent(); }} />
        </div>` : html`<div class="row3">
          <${GBtn} icon="share" onClick=${() => shareItems([item.id])} />
          <div class="gcap glass">
            <button aria-label=${item?.f ? 'Unfavorite' : 'Favorite'} onClick=${toggleFav} style=${item?.f ? 'color:var(--pink)' : ''}><${Icon} n=${item?.f ? 'heartf' : 'heart'} /></button>
            <button aria-label="Info" aria-pressed=${!!info} onClick=${() => setInfo((x) => !x)}><${Icon} n="info" /></button>
            <button aria-label="People" onClick=${() => setPerformers([item.id], { performerIds: detail?.performers?.map((p) => p.id) || [] })}><${Icon} n="person" /></button>
          </div>
          <${GBtn} icon="trash" onClick=${doTrash} />
        </div>`}
    </div>
    ${info && detail && html`<${InfoPanel} d=${detail} onClose=${() => setInfo(false)} nav=${nav} closeViewer=${onClose} />`}
  </div>`;
}

function Slide({ it, offset, cur, box, ui, liveOn, onEnded }) {
  const [hiOk, setHiOk] = useState(false);
  return html`<div class=${cls('slide', cur && 'cur')} style=${`transform:translateX(${offset}px)`}>
    <div class="media" style=${`left:${box.left}px;top:${box.top}px;width:${box.w}px;height:${box.h}px`}>
      ${it.k === 'video' ? (cur ? html`<${VideoPlayer} it=${it} ui=${ui} onEnded=${onEnded} />` : html`<img class="lo" style="filter:none" src=${thumbUrl(it.id, it.v)} alt="" />`)
      : html`<img class="lo" src=${thumbUrl(it.id, it.v)} alt="" />
        <img class=${cls('hi', hiOk && 'ok')} src=${`/api/media/${it.id}/display`} alt="" decoding="async" onLoad=${() => setHiOk(true)} draggable="false" />
        ${liveOn && html`<${LiveVideo} it=${it} />`}`}
    </div>
  </div>`;
}

function LiveVideo({ it }) {
  const [src, setSrc] = useState(null);
  useEffect(() => { get(`media/${it.id}/playback?live=1&sid=live`).then((p) => setSrc(p.url)).catch(() => {}); }, [it.id]);
  return src && html`<video src=${src} autoplay playsinline style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" />`;
}

let hlsMod = null;
function VideoPlayer({ it, ui, onEnded }) {
  const ref = useRef();
  const sid = useMemo(() => uid().replace(/[^a-z0-9]/g, ''), [it.id]);
  const [st, setSt] = useState({ playing: false, t: 0, d: it.d || 0, buf: 0, muted: false, waiting: true, err: null, mode: null });
  const scrub = useRef(null);
  const [host, setHost] = useState(null);
  useEffect(() => { setHost(ref.current?.closest('.viewer')?.querySelector('.vctl-host') || null); }, []);
  useEffect(() => {
    let hls = null; let off = false;
    const v = ref.current;
    (async () => {
      try {
        const p = await get(`media/${it.id}/playback?sid=${sid}`);
        if (off) return;
        if (it.web?.time) v.addEventListener('loadedmetadata', () => { try { v.currentTime = it.web.time; } catch { /* ignore */ } }, { once: true });
        setSt((s) => ({ ...s, mode: p.mode }));
        if (p.mode === 'hls' && !v.canPlayType('application/vnd.apple.mpegurl')) {
          hlsMod = hlsMod || (await import('/vendor/hls.mjs')).default;
          hls = new hlsMod({ maxBufferLength: 30 });
          hls.loadSource(p.url); hls.attachMedia(v);
        } else v.src = p.url;
        v.play().catch(() => setSt((s) => ({ ...s, playing: false, waiting: false })));
      } catch (e) { setSt((s) => ({ ...s, err: e.message, waiting: false })); }
    })();
    return () => {
      off = true;
      try { v.pause(); v.removeAttribute('src'); v.load(); } catch { /* ignore */ }
      hls?.destroy();
      fetch(`/api/media/${it.id}/hls/${sid}`, { method: 'DELETE' }).catch(() => {});
    };
  }, [it.id]);
  const v = () => ref.current;
  const guard = (fn) => () => { if (ref.current) fn(); };
  const ev0 = {
    onPlay: () => setSt((s) => ({ ...s, playing: true })),
    onPause: () => setSt((s) => ({ ...s, playing: false })),
    onTimeUpdate: () => { if (!scrub.current) setSt((s) => ({ ...s, t: v().currentTime })); },
    onDurationChange: () => { const d = v().duration; if (Number.isFinite(d)) setSt((s) => ({ ...s, d })); },
    onWaiting: () => setSt((s) => ({ ...s, waiting: true })),
    onPlaying: () => setSt((s) => ({ ...s, waiting: false })),
    onCanPlay: () => setSt((s) => ({ ...s, waiting: false })),
    onProgress: () => { const b = v().buffered; if (b.length) setSt((s) => ({ ...s, buf: b.end(b.length - 1) })); },
    onVolumeChange: () => setSt((s) => ({ ...s, muted: v().muted })),
    onError: () => setSt((s) => ({ ...s, err: 'This video could not be played', waiting: false })),
    onEnded: () => onEnded?.(),
  };
  const ev = Object.fromEntries(Object.entries(ev0).map(([k, f]) => [k, guard(f)]));
  const toggle = (e) => { e?.stopPropagation(); v().paused ? v().play() : v().pause(); };
  const seekFrom = (e) => {
    const t = e.touches ? e.touches[0] : e;
    const r = e.currentTarget.getBoundingClientRect();
    const p = clamp((t.clientX - r.left) / r.width, 0, 1);
    const time = p * (st.d || 0);
    setSt((s) => ({ ...s, t: time }));
    return time;
  };
  const sStart = (e) => { e.stopPropagation(); scrub.current = { el: e.currentTarget, was: !v().paused }; v().pause(); seekFrom(e); };
  const sMove = (e) => { if (!scrub.current) return; e.stopPropagation(); e.preventDefault?.(); const t = seekFrom(e); v().currentTime = t; };
  const sEnd = (e) => { if (!scrub.current) return; e.stopPropagation(); v().currentTime = st.t; if (scrub.current.was) v().play(); scrub.current = null; };
  const pct = st.d ? (st.t / st.d) * 100 : 0;
  return html`
    <video ref=${ref} playsinline webkit-playsinline preload="auto" poster=${thumbUrl(it.id, it.v)} ...${ev} />
    ${st.waiting && !st.err && html`<div class="spinner" />`}
    ${st.err && html`<div class="playbig glass" style="width:auto;padding:0 18px;margin-left:-110px;width:220px;font-size:14px;font-weight:600">${st.err}</div>`}
    ${!st.playing && !st.waiting && !st.err && ui && html`<button class="playbig glass chrome" onClick=${toggle} onTouchEnd=${(e) => { e.stopPropagation(); e.preventDefault(); toggle(); }}><${Icon} n="play" /></button>`}
    ${host && createPortal(html`<div class="vctl glass"
      onTouchStart=${(e) => e.stopPropagation()} onClick=${(e) => e.stopPropagation()}>
      <button onClick=${toggle}><${Icon} n=${st.playing ? 'pause' : 'play'} /></button>
      <span class="time">${fmtDur(st.t)}</span>
      <div class=${cls('scrub', scrub.current && 'active')} onTouchStart=${sStart} onTouchMove=${sMove} onTouchEnd=${sEnd}
        onMouseDown=${(e) => { sStart(e); const m = (ev2) => sMove({ ...ev2, currentTarget: scrub.current?.el, stopPropagation() {}, clientX: ev2.clientX }); const u = () => { sEnd({ stopPropagation() {} }); removeEventListener('mousemove', m); removeEventListener('mouseup', u); }; addEventListener('mousemove', m); addEventListener('mouseup', u); }}>
        <div class="rail"><div class="buf" style=${`width:${st.d ? (st.buf / st.d) * 100 : 0}%`} /><div class="fill" style=${`width:${pct}%`} /></div>
      </div>
      <span class="time">-${fmtDur((st.d || 0) - st.t)}</span>
      <button onClick=${() => { v().muted = !v().muted; }}><${Icon} n=${st.muted ? 'mute' : 'sound'} /></button>
    </div>`, host)}`;
}

function InfoPanel({ d, onClose, nav, closeViewer }) {
  const [caption, setCaption] = useState(d.caption || '');
  const [all, setAll] = useState(false);
  const m = d.meta || {};
  const mp = d.width && d.height ? `${((d.width * d.height) / 1e6).toFixed(1)} MP` : '';
  const camera = [m.Make, m.Model].filter(Boolean).join(' ').replace(/^(\w+) \1/, '$1');
  const exposure = [m.ISO && `ISO ${m.ISO}`, m.FocalLength && `${Math.round(m.FocalLength)} mm`, m.FNumber && `ƒ${m.FNumber}`,
    m.ExposureTime && (m.ExposureTime < 1 ? `1/${Math.round(1 / m.ExposureTime)} s` : `${m.ExposureTime} s`)].filter(Boolean);
  const gps = m.GPSLatitude != null && m.GPSLongitude != null;
  const play = d.kind === 'video' ? (d.playable === 1 ? 'Plays natively' : d.has_copy ? 'Optimized copy ready' : d.converting ? 'Converting…' : 'Streams via live conversion') : null;
  const saveCaption = () => { if (caption !== (d.caption || '')) patch(`media/${d.id}`, { caption }).catch(toastErr); };
  const rename = async () => {
    const n = await promptBox('Rename', { value: d.filename.replace(/\.[^.]+$/, ''), ok: 'Rename' });
    if (n) { await patch(`media/${d.id}`, { filename: n }); bus.emit('media-changed'); }
  };
  const go = (route) => { closeViewer(); nav.push(route); };
  const sw = useRef(null);
  return html`<div class="infopanel glass strong" onTouchStart=${(e) => { e.stopPropagation(); const el = e.currentTarget; sw.current = el.scrollTop <= 0 ? e.touches[0].clientY : null; }}
    onTouchMove=${(e) => e.stopPropagation()} onTouchEnd=${(e) => { e.stopPropagation(); if (sw.current != null && e.changedTouches[0].clientY - sw.current > 70) onClose(); sw.current = null; }} onClick=${(e) => e.stopPropagation()}>
    <div class="grab" style="width:36px;height:5px;border-radius:3px;background:var(--label3);margin:8px auto 0" />
    <div class="ihead">
      <div class="fname" onClick=${rename}>${d.filename}</div>
      <div class="when">${new Date(d.taken_at || d.added_at).toLocaleString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</div>
    </div>
    <div class="caption"><textarea rows="1" placeholder="Add a Caption" value=${caption} onInput=${(e) => setCaption(e.target.value)} onBlur=${saveCaption} /></div>
    <div class="infobox">
      <div class="ib-title"><span>${camera || (d.kind === 'video' ? 'Video' : d.kind === 'gif' ? 'GIF' : 'Photo')}</span><span class="pill">${d.ext.toUpperCase()}</span></div>
      <div class="ib-meta">${[mp, d.width && `${d.width} × ${d.height}`, fmtSize(d.size), d.duration && fmtDur(d.duration)].filter(Boolean).map((x) => html`<span>${x}</span>`)}</div>
      ${exposure.length > 0 && html`<div class="ib-meta">${exposure.map((x) => html`<span>${x}</span>`)}</div>`}
      ${d.kind === 'video' && html`<dl class="kv">
        <dt>Video</dt><dd>${(d.vcodec || '?').toUpperCase()}${d.fps ? ` · ${d.fps} fps` : ''}</dd>
        <dt>Audio</dt><dd>${d.acodec ? d.acodec.toUpperCase() : 'None'}</dd>
        <dt>Container</dt><dd>${d.container}</dd>
        ${d.bitrate > 0 && html`<dt>Bitrate</dt><dd>${(d.bitrate / 1e6).toFixed(1)} Mbps</dd>`}
        <dt>iPhone</dt><dd>${play}</dd>
      </dl>`}
      ${gps && html`<dl class="kv"><dt>Location</dt><dd>${Number(m.GPSLatitude).toFixed(4)}, ${Number(m.GPSLongitude).toFixed(4)}</dd></dl>`}
    </div>
    ${d.kind === 'video' && d.playable !== 1 && !d.has_copy && !d.converting && html`<div class="pad16" style="margin-bottom:14px"><button class="big-btn sec" onClick=${() => convertItems([d.id])}>Convert for iPhone</button></div>`}
    <div class="infobox">
      <div class="ib-title"><span>People</span><button style="color:var(--tint)" onClick=${() => setPerformers([d.id], { performerIds: d.performers.map((p) => p.id) })}>Edit</button></div>
      <div class="chips mt">${d.performers.length ? d.performers.map((p) => html`<button class="chip" onClick=${() => go({ v: 'media', scope: `performer:${p.id}`, title: p.name })}><${Icon} n="person" />${p.name}</button>`) : html`<span class="muted">None</span>`}</div>
    </div>
    <div class="infobox">
      <div class="ib-title"><span>Tags</span><button style="color:var(--tint)" onClick=${() => editTags([d.id], { tags: d.tags.map((t) => t.name) })}>Edit</button></div>
      <div class="chips mt">${d.tags.length ? d.tags.map((t) => html`<button class="chip" onClick=${() => go({ v: 'media', scope: `tag:${t.id}`, title: `#${t.name}` })}>#${t.name}</button>`) : html`<span class="muted">None</span>`}</div>
    </div>
    <div class="infobox">
      <div class="ib-title"><span>Albums</span><button style="color:var(--tint)" onClick=${() => addToAlbum([d.id])}>Add</button></div>
      <div class="chips mt">${d.albums.length ? d.albums.map((a) => html`<button class="chip" onClick=${() => go({ v: 'media', scope: `album:${a.id}`, title: a.name })}><${Icon} n="album" />${a.name}</button>`) : html`<span class="muted">None</span>`}</div>
    </div>
    <div class="infobox"><dl class="kv" style="margin:0">
      <dt>Added</dt><dd>${new Date(d.added_at).toLocaleString()}</dd>
      <dt>Source</dt><dd>${d.source_name || d.source}</dd>
      ${d.source_url && html`<dt>From</dt><dd><button style="color:var(--tint);text-align:right;word-break:break-all" onClick=${() => { closeViewer(); nav.openUrl(d.source_url); }}>${d.source_url.slice(0, 80)}</button></dd>`}
    </dl></div>
    <div class="infobox">
      <button class="ib-title" style="width:100%" onClick=${() => setAll(!all)}><span>All Metadata</span><${Icon} n=${all ? 'up' : 'down'} /></button>
      ${all && html`<dl class="kv mono" style="font-size:11px">${Object.entries(m).map(([k, v]) => html`<dt>${k}</dt><dd>${typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>`)}</dl>`}
    </div>
  </div>`;
}
