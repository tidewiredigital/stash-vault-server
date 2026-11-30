import { html, useState, useEffect, useMemo, useRef, get, post, cls, thumbUrl } from './lib.js';
import { Icon } from './icons.js';
import { sheet, Sheet, Seg, Spinner, promptBox, toastErr, List, Row } from './ui.js';

/**
 * Destination / assignment picker.
 * mode: 'full' (album + people + tags), 'album', 'performer', 'tag'
 * Returns { albumIds, newAlbumName, performerIds, newPerformers, tags, performerMode, tagMode } or null
 */
export function pickDest({ title = 'Save To', mode = 'full', confirm = 'Save', initial = {}, showModes = false } = {}) {
  return sheet((close) => html`<${DestPicker} close=${close} title=${title} mode=${mode} confirm=${confirm} initial=${initial} showModes=${showModes} />`);
}

function DestPicker({ close, title, mode, confirm, initial, showModes }) {
  const [albums, setAlbums] = useState(null);
  const [performers, setPerformers] = useState(null);
  const [tags, setTags] = useState(null);
  const [albumId, setAlbumId] = useState(initial.albumIds?.[0] || null);
  const [newAlbum, setNewAlbum] = useState('');
  const [selP, setSelP] = useState(new Set(initial.performerIds || []));
  const [newP, setNewP] = useState([]);
  const [selT, setSelT] = useState(new Set(initial.tags || []));
  const [q, setQ] = useState('');
  const [tq, setTq] = useState('');
  const [aq, setAq] = useState('');
  const [pMode, setPMode] = useState('add');
  const [tMode, setTMode] = useState('add');
  const showA = mode === 'full' || mode === 'album';
  const showP = mode === 'full' || mode === 'performer';
  const showT = mode === 'full' || mode === 'tag';

  useEffect(() => {
    if (showA) get('albums?parent=all').then((a) => setAlbums(a.filter((x) => !x.folder))).catch(toastErr);
    if (showP) get('performers').then(setPerformers).catch(toastErr);
    if (showT) get('tags').then(setTags).catch(toastErr);
  }, []);

  const done = () => close({
    albumIds: albumId ? [albumId] : [], newAlbumName: newAlbum || undefined,
    performerIds: [...selP], newPerformers: newP, tags: [...selT], performerMode: pMode, tagMode: tMode,
  });
  const toggle = (set, setter, v) => { const n = new Set(set); n.has(v) ? n.delete(v) : n.add(v); setter(n); };
  const pList = (performers || []).filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase()));
  const exact = (performers || []).some((p) => p.name.toLowerCase() === q.trim().toLowerCase()) || newP.some((n) => n.toLowerCase() === q.trim().toLowerCase());
  const aList = (albums || []).filter((a) => !aq || `${a.path} ${a.name}`.toLowerCase().includes(aq.toLowerCase()));

  return html`<${Sheet} close=${() => close(null)} title=${title} full=${mode === 'full'}
    right=${html`<button class="gbtn tint" onClick=${done}>${confirm}</button>`}>
    ${showA && html`
      <div class="list-head">Album</div>
      ${albums && albums.length > 6 && html`<div class="pad16" style="margin-bottom:10px"><div class="searchfield glass"><${Icon} n="search" /><input placeholder="Find album" value=${aq} onInput=${(e) => setAq(e.target.value)} /></div></div>`}
      <div class="list">
        ${mode === 'full' && html`<${Row} label="None" onClick=${() => { setAlbumId(null); setNewAlbum(''); }} check=${!albumId && !newAlbum} />`}
        ${newAlbum && html`<${Row} icon="plus" label=${newAlbum} sub="New album" check=${true} onClick=${() => setNewAlbum('')} />`}
        <${Row} icon="plus" color="var(--green)" label="New Album…" tint onClick=${async () => {
          const n = await promptBox('New Album', { placeholder: 'Title', ok: 'Create' });
          if (n) { setNewAlbum(n); setAlbumId(null); }
        }} />
        ${!albums ? html`<${Spinner} />` : aList.slice(0, 200).map((a) => html`<${Row} key=${a.id}
          label=${a.name} sub=${a.path || null} value=${a.count} check=${albumId === a.id} onClick=${() => { setAlbumId(a.id); setNewAlbum(''); }} />`)}
      </div>`}
    ${showP && html`
      <div class="list-head">People</div>
      ${showModes && html`<div class="pad16" style="margin-bottom:10px"><${Seg} value=${pMode} onChange=${setPMode} options=${[['add', 'Add'], ['set', 'Replace'], ['remove', 'Remove']]} /></div>`}
      ${(selP.size > 0 || newP.length > 0) && html`<div class="chips pad16" style="margin-bottom:10px">
        ${[...selP].map((id) => { const p = performers?.find((x) => x.id === id); return p && html`<button class="chip on" onClick=${() => toggle(selP, setSelP, id)}>${p.name} <${Icon} n="x" /></button>`; })}
        ${newP.map((n) => html`<button class="chip on" onClick=${() => setNewP(newP.filter((x) => x !== n))}>${n} <${Icon} n="x" /></button>`)}
      </div>`}
      <div class="pad16" style="margin-bottom:10px"><div class="searchfield glass"><${Icon} n="search" />
        <input placeholder="Search or add a person" value=${q} onInput=${(e) => setQ(e.target.value)}
          onKeyDown=${(e) => { if (e.key === 'Enter' && q.trim() && !exact) { setNewP([...newP, q.trim()]); setQ(''); } }} /></div></div>
      <div class="list">
        ${q.trim() && !exact && html`<${Row} icon="plus" color="var(--green)" tint label=${`Add “${q.trim()}”`} onClick=${() => { setNewP([...newP, q.trim()]); setQ(''); }} />`}
        ${!performers ? html`<${Spinner} />` : pList.slice(0, 150).map((p) => html`<${Row} key=${p.id} label=${p.name} value=${p.count} check=${selP.has(p.id)} onClick=${() => toggle(selP, setSelP, p.id)} />`)}
        ${performers && !performers.length && !q && html`<div class="row muted small">No people yet — type a name above to add one.</div>`}
      </div>`}
    ${showT && html`
      <div class="list-head">Tags</div>
      ${showModes && html`<div class="pad16" style="margin-bottom:10px"><${Seg} value=${tMode} onChange=${setTMode} options=${[['add', 'Add'], ['set', 'Replace'], ['remove', 'Remove']]} /></div>`}
      <div class="chips pad16" style="margin-bottom:10px">
        ${[...selT].map((t) => html`<button class="chip on" onClick=${() => toggle(selT, setSelT, t)}>${t} <${Icon} n="x" /></button>`)}
      </div>
      <div class="pad16" style="margin-bottom:10px"><div class="searchfield glass"><${Icon} n="tag" />
        <input placeholder="Add a tag and press return" value=${tq} onInput=${(e) => setTq(e.target.value)} autocapitalize="off"
          onKeyDown=${(e) => { if ((e.key === 'Enter' || e.key === ',') && tq.trim()) { e.preventDefault(); setSelT(new Set([...selT, tq.trim().replace(/,$/, '')])); setTq(''); } }} /></div></div>
      <div class="chips pad16" style="margin-bottom:14px">
        ${(tags || []).filter((t) => !selT.has(t.name) && (!tq || t.name.toLowerCase().includes(tq.toLowerCase()))).slice(0, 60)
          .map((t) => html`<button class="chip" onClick=${() => { setSelT(new Set([...selT, t.name])); setTq(''); }}>${t.name}</button>`)}
      </div>`}
  <//>`;
}

/** Pick a folder (for moving albums). Returns { id|null } or undefined if cancelled */
export function pickFolder(title = 'Move To') {
  return sheet((close) => html`<${FolderPicker} close=${close} title=${title} />`);
}
function FolderPicker({ close, title }) {
  const [list, setList] = useState(null);
  useEffect(() => { get('albums?parent=all').then((a) => setList(a.filter((x) => x.folder))); }, []);
  return html`<${Sheet} close=${() => close(undefined)} title=${title}>
    <div class="list">
      <${Row} icon="collections" label="Top Level" onClick=${() => close({ id: null })} />
      ${!list ? html`<${Spinner} />` : list.map((f) => html`<${Row} icon="folder" color="var(--teal)" label=${f.name} sub=${f.path || null} onClick=${() => close({ id: f.id })} />`)}
    </div>
  <//>`;
}

// ---------- renamer ----------
const TOKENS = [['{name}', 'Name'], ['{performer}', 'Person'], ['{performers}', 'All people'], ['{album}', 'Album'], ['{tags}', 'Tags'],
  ['{taken}', 'Date taken'], ['{added}', 'Date added'], ['{n:3}', 'Counter'], ['{res}', 'Resolution'], ['{duration}', 'Duration'], ['{source}', 'Source']];

export function renameSheet(ids) {
  return sheet((close) => html`<${Renamer} close=${close} ids=${ids} />`);
}
function Renamer({ close, ids }) {
  const [opt, setOpt] = useState({ mode: 'pattern', pattern: ids.length > 1 ? '{performer} - {name}' : '{name}', find: '', replace: '', regex: false, case: 'none', spaces: 'keep', start: 1 });
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef();
  const set = (k, v) => setOpt((o) => ({ ...o, [k]: v }));
  useEffect(() => {
    const t = setTimeout(() => post('rename/preview', { ids, ...opt }).then(setPreview).catch((e) => setPreview({ error: e.message })), 250);
    return () => clearTimeout(t);
  }, [JSON.stringify(opt)]);
  const insert = (tok) => {
    const el = inputRef.current; const s = el?.selectionStart ?? opt.pattern.length;
    set('pattern', opt.pattern.slice(0, s) + tok + opt.pattern.slice(el?.selectionEnd ?? s));
  };
  const apply = async () => {
    setBusy(true);
    try { await post('rename/apply', { ids, ...opt }); close(true); } catch (e) { toastErr(e); } finally { setBusy(false); }
  };
  const changed = Array.isArray(preview) ? preview.filter((p) => p.from !== p.to).length : 0;
  return html`<${Sheet} full close=${() => close(false)} title=${`Rename ${ids.length} Item${ids.length > 1 ? 's' : ''}`}
    right=${html`<button class="gbtn tint" disabled=${busy || !changed} onClick=${apply}>Rename</button>`}>
    <div class="pad16" style="margin-bottom:14px;display:flex;justify-content:center"><${Seg} value=${opt.mode} onChange=${(v) => set('mode', v)} options=${[['pattern', 'Pattern'], ['replace', 'Find & Replace']]} /></div>
    ${opt.mode === 'pattern' ? html`
      <${List} foot="Tap a token to insert it. The file extension is kept automatically.">
        <div class="row"><input ref=${inputRef} class="rinput left mono" value=${opt.pattern} onInput=${(e) => set('pattern', e.target.value)} autocapitalize="off" autocorrect="off" /></div>
      <//>
      <div class="chips pad16" style="margin:-8px 0 18px">${TOKENS.map(([t, l]) => html`<button class="chip" onClick=${() => insert(t)}>${l}</button>`)}</div>
      ${opt.pattern.includes('{n') && html`<${List}><div class="row"><span class="rmain">Start counter at</span><input class="rinput" type="number" inputmode="numeric" value=${opt.start} onInput=${(e) => set('start', e.target.value)} /></div><//>`}`
    : html`<${List}>
        <div class="row"><span class="rmain" style="flex:none;width:80px">Find</span><input class="rinput left mono" value=${opt.find} onInput=${(e) => set('find', e.target.value)} autocapitalize="off" autocorrect="off" /></div>
        <div class="row"><span class="rmain" style="flex:none;width:80px">Replace</span><input class="rinput left mono" value=${opt.replace} onInput=${(e) => set('replace', e.target.value)} autocapitalize="off" autocorrect="off" /></div>
        <div class="row"><span class="rmain">Regular expression</span><button class=${cls('switch', opt.regex && 'on')} onClick=${() => set('regex', !opt.regex)} /></div>
      <//>`}
    <${List}>
      <div class="row"><span class="rmain">Case</span><select class="rinput" value=${opt.case} onChange=${(e) => set('case', e.target.value)}>
        <option value="none">Unchanged</option><option value="title">Title Case</option><option value="lower">lowercase</option><option value="upper">UPPERCASE</option></select></div>
      <div class="row"><span class="rmain">Spaces</span><select class="rinput" value=${opt.spaces} onChange=${(e) => set('spaces', e.target.value)}>
        <option value="keep">Unchanged</option><option value="spaces">Dots/underscores → spaces</option><option value="dots">Spaces → dots</option><option value="underscores">Spaces → underscores</option></select></div>
    <//>
    <div class="list-head">Preview ${Array.isArray(preview) ? `· ${changed} change${changed === 1 ? '' : 's'}` : ''}</div>
    <div class="list">
      ${!preview ? html`<${Spinner} />` : preview.error ? html`<div class="row" style="color:var(--red)">${preview.error}</div>`
        : preview.slice(0, 200).map((p) => html`<div class="row" style="flex-direction:column;align-items:stretch;gap:2px">
          <div class="small muted" style="text-decoration:${p.from !== p.to ? 'line-through' : 'none'};word-break:break-all">${p.from}</div>
          ${p.from !== p.to && html`<div class="small" style="word-break:break-all;font-weight:600">${p.to}</div>`}</div>`)}
    </div>
  <//>`;
}

export { thumbUrl, useMemo };
