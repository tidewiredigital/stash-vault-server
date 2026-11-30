// Optional features that aren't part of every build. They are only loaded (dynamic import) when the server
// says it has them (GET /api/capabilities), so a build without them shows no trace: no nav item, no request.
//
// An extension module's default export looks like:
//   { views: { id: Component }, tab: { id, label, icon }, overviewCard, activitySection, onClearActivity,
//     settingsRows: [{ section, icon, color, label, sub }], settingsSections: { id: { title, Body } }, sources: [{ scope, label, icon, color }] }
import { createStore, get } from './lib.js';

export const ext = createStore({ caps: null, list: [] });

let loading = null;
export function loadExtensions() {
  if (loading) return loading;
  loading = (async () => {
    let caps = null;
    try { caps = await get('capabilities'); } catch { /* older server or locked */ }
    const list = [];
    if (caps && (caps.indexers || caps.downloads || caps.downloadsModule)) {
      try {
        const m = await import('./arr.js');
        if (m?.default) list.push(m.default);
      } catch { /* not part of this build */ }
    }
    ext.set({ caps: caps || {}, list });
  })();
  return loading;
}
/** forget what was loaded (sign out / switch vault) */
export function resetExtensions() { loading = null; ext.set({ caps: null, list: [] }); }

/** every extension's contribution of one kind, flattened */
export const contributions = (list, key) => list.flatMap((e) => (Array.isArray(e[key]) ? e[key] : e[key] ? [e[key]] : []));
