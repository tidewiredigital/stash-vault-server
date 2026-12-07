import { post, patch, bus, get } from './lib.js';
import { toast, toastErr, confirmBox, menu, alertBox } from './ui.js';
import { pickDest, renameSheet } from './pickers.js';

const changed = () => bus.emit('media-changed');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

export async function shareItems(ids) {
  if (!ids.length) return;
  // iOS share sheet (Save to Photos, AirDrop…) needs HTTPS; fall back to a download otherwise
  if (window.isSecureContext && navigator.canShare && ids.length <= 20) {
    try {
      toast('Preparing…', 'info', 1500, 'share');
      const files = await Promise.all(ids.map(async (id) => {
        const info = await get(`media/${id}`);
        const r = await fetch(`/api/media/${id}/file`);
        const b = await r.blob();
        return new File([b], info.filename, { type: info.mime || b.type });
      }));
      if (navigator.canShare({ files })) { await navigator.share({ files }); return; }
    } catch (e) { if (e?.name === 'AbortError') return; }
  }
  downloadItems(ids);
}

export function downloadItems(ids) {
  if (ids.length > 300) {
    // a long list goes in a form: as a web address it gets too long and the download quietly fails
    const f = document.createElement('form');
    f.method = 'POST'; f.action = '/api/download'; f.style.display = 'none';
    const i = document.createElement('input'); i.type = 'hidden'; i.name = 'ids'; i.value = ids.join(','); f.appendChild(i);
    document.body.appendChild(f); f.submit(); f.remove();
  } else {
    const a = document.createElement('a');
    a.href = `/api/download?ids=${ids.join(',')}`;
    a.download = '';
    document.body.appendChild(a); a.click(); a.remove();
  }
  if (ids.length > 1) toast(`Downloading ${ids.length} items as a zip`, 'info');
}

export async function setFavorite(ids, on) {
  try { await post('media/bulk', { ids, action: on ? 'favorite' : 'unfavorite' }); changed(); } catch (e) { toastErr(e); }
}

export async function addToAlbum(ids) {
  const d = await pickDest({ title: 'Add to Album', mode: 'album', confirm: 'Add' });
  if (!d || (!d.albumIds.length && !d.newAlbumName)) return;
  try { await post('media/assign', { ids, albumIds: d.albumIds, newAlbumName: d.newAlbumName }); toast(`Added ${plural(ids.length, 'item')}`, 'ok'); changed(); } catch (e) { toastErr(e); }
}

export async function setPerformers(ids, initial) {
  const d = await pickDest({ title: 'People', mode: 'performer', confirm: 'Done', showModes: ids.length > 1, initial });
  if (!d) return;
  try {
    await post('media/assign', { ids, performerIds: d.performerIds, newPerformers: d.newPerformers, performerMode: ids.length > 1 ? d.performerMode : 'set' });
    toast('People updated', 'ok'); changed();
  } catch (e) { toastErr(e); }
}

export async function editTags(ids, initial) {
  const d = await pickDest({ title: 'Tags', mode: 'tag', confirm: 'Done', showModes: ids.length > 1, initial });
  if (!d) return;
  try { await post('media/assign', { ids, tags: d.tags, tagMode: ids.length > 1 ? d.tagMode : 'set' }); toast('Tags updated', 'ok'); changed(); } catch (e) { toastErr(e); }
}

export async function renameItems(ids) {
  if (await renameSheet(ids)) { toast('Renamed', 'ok'); changed(); }
}

export async function trashItems(ids) {
  if (!await confirmBox(null, `${plural(ids.length, 'item')} will be moved to Recently Deleted.`, `Delete ${plural(ids.length, 'Item')}`, true)) return false;
  try { await post('media/bulk', { ids, action: 'trash' }); changed(); return true; } catch (e) { toastErr(e); return false; }
}
export async function restoreItems(ids) {
  try { await post('media/bulk', { ids, action: 'restore' }); changed(); toast(`Recovered ${plural(ids.length, 'item')}`, 'ok'); } catch (e) { toastErr(e); }
}
export async function deleteForever(ids) {
  if (!await confirmBox(null, `This permanently deletes ${plural(ids.length, 'item')}. This can't be undone.`, 'Delete', true)) return false;
  try { await post('media/bulk', { ids, action: 'delete' }); changed(); return true; } catch (e) { toastErr(e); return false; }
}
export async function convertItems(ids) {
  try { await post('media/bulk', { ids, action: 'convert' }); toast('Converting in the background. See Activity.', 'ok'); } catch (e) { toastErr(e); }
}
export async function removeFromAlbum(albumId, ids) {
  try { await post(`albums/${albumId}/remove`, { ids }); changed(); } catch (e) { toastErr(e); }
}
export async function setCover(kind, id, mediaId) {
  try { await patch(`${kind}/${id}`, { coverMediaId: mediaId }); toast('Cover updated', 'ok'); bus.emit('collections-changed'); } catch (e) { toastErr(e); }
}

/** Shared "more" menu for a set of ids (grid selection / long-press / viewer) */
export function itemMenu(anchor, ids, { scope, fav, onSelect, isVideo, extra = [] } = {}) {
  const [kind, arg] = String(scope || '').split(':');
  const n = ids.length;
  return menu(anchor, [
    ...extra,
    { label: 'Share', icon: 'share', onClick: () => shareItems(ids) },
    { label: n > 1 ? 'Download Zip' : 'Download', icon: 'download', onClick: () => downloadItems(ids) },
    { sep: true },
    { label: fav ? 'Unfavorite' : 'Favorite', icon: fav ? 'heartf' : 'heart', onClick: () => setFavorite(ids, !fav) },
    { label: 'Add to Album', icon: 'album', onClick: () => addToAlbum(ids) },
    { label: 'Set Person', icon: 'person', onClick: () => setPerformers(ids) },
    { label: 'Tags', icon: 'tag', onClick: () => editTags(ids) },
    { label: 'Rename', icon: 'pencil', onClick: () => renameItems(ids) },
    { label: 'Storage Location…', icon: 'storage', onClick: () => changeLocation(ids) },
    isVideo && { label: 'Convert for iPhone', icon: 'film', onClick: () => convertItems(ids) },
    kind === 'album' && n === 1 && { label: 'Make Album Cover', icon: 'photo', onClick: () => setCover('albums', arg, ids[0]) },
    kind === 'performer' && n === 1 && { label: 'Make Profile Photo', icon: 'person', onClick: () => setCover('performers', arg, ids[0]) },
    onSelect && { label: 'Select', icon: 'checkc', onClick: onSelect },
    { sep: true },
    kind === 'album' && { label: 'Remove from Album', icon: 'minus', onClick: () => removeFromAlbum(arg, ids) },
    { label: 'Delete', icon: 'trash', danger: true, onClick: () => trashItems(ids) },
  ]);
}

/** App Data (cache) ↔ Library folder (array), for one item or a selection */
export async function changeLocation(ids) {
  try {
    const st = await get('storage');
    if (!st.library.ready) {
      return alertBox({ title: 'No Library Folder Yet', message: 'To keep photos and videos on the array instead of App Data: in Unraid, Docker → Stash → Edit → set "Library folder" (container path /library) to a share like /mnt/user/stash/, then Apply. Then Settings → Storage shows where your library is stored.' });
    }
    let here = null;
    if (ids.length === 1) here = (await get(`media/${ids[0]}`)).location || 'appdata';
    const to = await alertBox({
      title: ids.length === 1 ? `Stored in ${here === 'library' ? 'the Library Folder' : 'App Data'}` : `Move ${ids.length} items`,
      message: 'App Data is usually your cache drive (fast). The Library folder is on the array (more space). Thumbnails always stay in App Data.',
      vertical: true,
      buttons: [
        ...(here !== 'library' ? [{ label: 'Move to Library Folder', value: 'library', style: 'primary' }] : []),
        ...(here !== 'appdata' ? [{ label: 'Move to App Data', value: 'appdata', style: here ? 'primary' : undefined }] : []),
        { label: 'Cancel', value: false },
      ],
    });
    if (!to) return;
    if (ids.length === 1) { await post(`media/${ids[0]}/location`, { to }); toast(to === 'library' ? 'Moved to the Library folder' : 'Moved to App Data', 'ok'); }
    else { await post('storage/move', { to, ids }); toast('Moving… progress shows in Activity', 'ok'); }
  } catch (e) { toastErr(e); }
}
