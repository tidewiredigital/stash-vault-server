import { html, useStore, app, api, post, bus } from './lib.js';
import { toast } from './ui.js';
import { pickDest } from './pickers.js';

const ACCEPT = 'image/*,video/*,.mkv,.avi,.wmv,.flv,.webm,.m4v,.mov,.ts,.m2ts,.mts,.heic,.heif,.dng,.zip,.rar,.7z';

export function openImport(preset = {}) {
  const input = document.createElement('input');
  input.type = 'file'; input.multiple = true; input.accept = ACCEPT;
  input.style.display = 'none';
  input.onchange = async () => {
    const files = [...input.files]; input.remove();
    if (!files.length) return;
    const dest = preset.albumIds ? preset : await pickDest({ title: `Import ${files.length} Item${files.length > 1 ? 's' : ''}`, confirm: 'Import', initial: preset });
    if (!dest) return;
    uploadFiles(files, dest);
  };
  document.body.appendChild(input);
  input.click();
}

let queue = [];
let running = 0;
let emitT = null;
const changed = () => { clearTimeout(emitT); emitT = setTimeout(() => bus.emit('media-changed'), 600); };

export function uploadFiles(files, dest) {
  const st = app.get().uploads || { total: 0, done: 0, failed: 0, dup: 0, quar: 0, bytes: 0, sent: 0, errors: [] };
  app.set({ uploads: { ...st, total: st.total + files.length, bytes: st.bytes + files.reduce((a, f) => a + f.size, 0) } });
  queue.push(...files.map((f) => ({ f, dest })));
  pump();
}

function pump() {
  while (running < 2 && queue.length) {
    const job = queue.shift(); running++;
    uploadOne(job).finally(() => { running--; pump(); finishIfDone(); });
  }
}

function upd(fn) { app.set({ uploads: fn(app.get().uploads) }); }

async function uploadOne({ f, dest }) {
  upd((u) => ({ ...u, name: f.name }));
  try {
    const init = await post('upload/init', { name: f.name, size: f.size, lastModified: f.lastModified });
    for (let off = 0; off < f.size || off === 0; off += init.chunk) {
      const blob = f.slice(off, off + init.chunk);
      let tries = 0;
      for (;;) {
        try {
          const r = await api(`upload/${init.id}?offset=${off}`, { method: 'PUT', body: blob, raw: true, headers: { 'Content-Type': 'application/octet-stream' } });
          if (!r.ok) throw new Error(`Upload failed (${r.status})`);
          break;
        } catch (e) { if (++tries > 3) throw e; await new Promise((r) => setTimeout(r, 1000 * tries)); }
      }
      upd((u) => ({ ...u, sent: u.sent + blob.size }));
      if (f.size === 0) break;
    }
    const r = await post(`upload/${init.id}/complete`, { dest });
    // counted from what the server says it imported (a zip holds many items)
    upd((u) => ({ ...u, done: u.done + 1, imported: (u.imported || 0) + (r.imported || 0), dup: u.dup + (r.duplicates || 0), quar: (u.quar || 0) + (r.quarantined?.length || 0), failed: u.failed + (r.failed || 0), errors: [...u.errors, ...(r.errors || [])] }));
    changed();
  } catch (e) {
    upd((u) => ({ ...u, done: u.done + 1, failed: u.failed + 1, errors: [...u.errors, `${f.name}: ${e.message}`] }));
  }
}

function finishIfDone() {
  const u = app.get().uploads;
  if (!u || u.done < u.total || running || queue.length) return;
  const ok = u.imported || 0;
  toast(u.failed ? `${ok} imported, ${u.failed} failed${u.errors[0] ? ` (${u.errors[0]})` : ''}` : `Imported ${ok} item${ok === 1 ? '' : 's'}${u.dup ? ` (${u.dup} already in library)` : ''}`, u.failed ? 'err' : 'ok', 5000);
  if (u.quar) toast(`${u.quar} program/script file${u.quar > 1 ? 's were' : ' was'} blocked and quarantined (Settings → Quarantine)`, 'err', 6000);
  bus.emit('media-changed'); bus.emit('collections-changed');
  setTimeout(() => { if (app.get().uploads?.done === app.get().uploads?.total) app.set({ uploads: null }); }, 1500);
}

export function UploadHud() {
  const u = useStore(app, (s) => s.uploads);
  if (!u) return null;
  const pct = u.bytes ? Math.min(100, (u.sent / u.bytes) * 100) : 0;
  return html`<div class="hud glass strong" style="position:fixed">
    <div style="display:flex;justify-content:space-between;gap:12px"><span>Importing ${Math.min(u.done + 1, u.total)} of ${u.total}</span><span class="muted">${Math.round(pct)}%</span></div>
    <div class="bar"><i style=${`width:${pct}%`} /></div>
    ${u.name && html`<div class="small muted" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${u.name}</div>`}
  </div>`;
}

let installed = false;
export function installDropZone() {
  if (installed) return; installed = true;
  let el = null; let depth = 0;
  const show = () => { if (el) return; el = document.createElement('div'); el.className = 'dropzone'; el.textContent = 'Drop to import'; document.body.appendChild(el); };
  const hide = () => { el?.remove(); el = null; depth = 0; };
  addEventListener('dragenter', (e) => { if (!app.get().auth?.unlocked || !e.dataTransfer?.types?.includes('Files')) return; depth++; show(); });
  addEventListener('dragleave', () => { if (--depth <= 0) hide(); });
  addEventListener('dragover', (e) => { if (el) e.preventDefault(); });
  addEventListener('drop', async (e) => {
    if (!el) return;
    e.preventDefault(); hide();
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    const dest = await pickDest({ title: `Import ${files.length} Item${files.length > 1 ? 's' : ''}`, confirm: 'Import' });
    if (dest) uploadFiles(files, dest);
  });
}
