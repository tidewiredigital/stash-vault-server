import { createContext } from 'preact';
import { useContext, createStore, ls } from './lib.js';

export const PaneCtx = createContext(null);
export const usePane = () => useContext(PaneCtx);

/** every top-level destination; each keeps its own navigation stack per pane */
export const BASE_TABS = ['overview', 'library', 'collections', 'people', 'tags', 'search', 'activity', 'settings'];
// the root view of a tab (people/tags reuse the list views)
const ROOT_VIEW = { people: 'performers', tags: 'tags' };
export const rootRoute = (t) => ({ v: ROOT_VIEW[t] || t, key: t, title: t === 'people' ? 'People' : t === 'tags' ? 'Tags' : undefined });
const freshPane = (tab = 'overview') => ({ tab, stacks: Object.fromEntries(BASE_TABS.map((t) => [t, [rootRoute(t)]])) });
/** a tab's stack, created on first use (tabs from optional features aren't in a fresh pane) */
export const stackOf = (p, t) => p.stacks[t] || [rootRoute(t)];

export const shell = createStore({
  split: false,
  ratio: ls.get('split.ratio', 0.5),
  dir: 'cols',
  focused: 0,
  wide: false,
  vault: null,
  panes: [freshPane(), freshPane('library')],
});
// persist navigation per vault so remounts / reloads return to the same place (never shared between vaults)
shell.sub((s) => { if (s.vault) ls.set(`nav.${s.vault}`, s.panes.map((p) => ({ tab: p.tab, stacks: Object.fromEntries(Object.entries(p.stacks).map(([k, v]) => [k, v.slice(0, 6)])) }))); });
export function initShell(vault) {
  const saved = ls.get(`nav.${vault}`, null);
  const ok = Array.isArray(saved) && saved.length === 2 && saved.every((p) => p?.stacks?.library);
  const fix = (p) => ({ ...freshPane(), ...p, stacks: { ...freshPane().stacks, ...(p.stacks || {}) } });
  shell.set({ vault, panes: ok ? saved.map(fix) : [freshPane(), freshPane('library')] });
}

export function updatePane(i, fn) {
  const panes = shell.get().panes.slice();
  panes[i] = fn(panes[i]);
  shell.set({ panes });
}
export const resetPanes = () => shell.set({ panes: [freshPane(), freshPane('library')] });
