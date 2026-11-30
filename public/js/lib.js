import { h, render, Fragment } from 'preact';
import { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect, useContext } from 'preact/hooks';
import htm from 'htm';

export const html = htm.bind(h);
export { h, render, Fragment, useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect, useContext };

// ---------- event bus ----------
const handlers = new Map();
export const bus = {
  on(ev, fn) { if (!handlers.has(ev)) handlers.set(ev, new Set()); handlers.get(ev).add(fn); return () => handlers.get(ev).delete(fn); },
  emit(ev, data) { for (const fn of handlers.get(ev) || []) { try { fn(data); } catch (e) { console.error(e); } } },
};
export function useBus(ev, fn, deps = []) { useEffect(() => bus.on(ev, fn), deps); }

// ---------- tiny store ----------
export function createStore(init) {
  let state = init; const subs = new Set();
  return {
    get: () => state,
    set(patch) { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }; subs.forEach((f) => f(state)); },
    sub(fn) { subs.add(fn); return () => subs.delete(fn); },
  };
}
export function useStore(store, sel = (s) => s) {
  const [v, setV] = useState(() => sel(store.get()));
  useEffect(() => store.sub((s) => setV(() => sel(s))), [store]);
  return v;
}

export const app = createStore({ auth: null, settings: {}, uploads: null, theme: 'dark' });

// ---------- API ----------
export class ApiError extends Error { constructor(msg, status, code) { super(msg); this.status = status; this.code = code; } }
export async function api(path, { method = 'GET', body, raw, signal, headers = {} } = {}) {
  const opts = { method, headers: { ...headers }, credentials: 'same-origin', signal };
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) {
    opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body);
  } else if (body !== undefined) opts.body = body;
  const r = await fetch(path.startsWith('/') ? path : `/api/${path}`, opts);
  if (raw) return r;
  let data = null;
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) data = await r.json(); else data = await r.text();
  if (!r.ok) {
    const err = new ApiError(data?.error || `Request failed (${r.status})`, r.status, data?.code);
    if (r.status === 401 && data?.code === 'auth') bus.emit('auth-lost');
    if (r.status === 403 && data?.code === 'locked') bus.emit('locked');
    if (r.status === 423) bus.emit('vault-key');
    throw err;
  }
  return data;
}
export const get = (p) => api(p);
export const post = (p, body) => api(p, { method: 'POST', body: body ?? {} });
export const patch = (p, body) => api(p, { method: 'PATCH', body });
export const put = (p, body) => api(p, { method: 'PUT', body });
export const del = (p, body) => api(p, { method: 'DELETE', body });

// ---------- formatting ----------
export const thumbUrl = (id, v = 1) => `/api/media/${id}/thumb?v=${v}`;
export function fmtDur(s) {
  s = Math.max(0, Math.round(s || 0));
  const hh = Math.floor(s / 3600); const mm = Math.floor((s % 3600) / 60); const ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}
export function fmtSize(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; n = Number(n);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = (m) => MONTHS[m];
export function fmtDay(t) {
  if (!t) return '';
  const d = new Date(t); const now = new Date();
  const days = Math.floor((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
  return d.toLocaleDateString(undefined, { month: 'long', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}
export const fmtTime = (t) => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
export function fmtAgo(t) {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  if (s < 86400 * 365) return `${Math.floor(s / 86400 / 30)}mo ago`;
  return `${Math.floor(s / 86400 / 365)}y ago`;
}
export const cls = (...a) => a.filter(Boolean).join(' ');
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const isTouch = () => matchMedia('(pointer: coarse)').matches;
export const ls = {
  get(k, d) { try { const v = localStorage.getItem(`stash.${k}`); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`stash.${k}`, JSON.stringify(v)); } catch { /* private mode */ } },
};
export const uid = () => Math.random().toString(36).slice(2, 10);
