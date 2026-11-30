// Where the library's files live: the App Data folder (/config/media, often on a cache drive) or the Library folder
// (/library, a folder you map to a bigger storage drive). New items follow a setting; existing items can be moved either
// way, one at a time, a selection, or the whole library ("switch"). A whole-library switch is remembered in the database,
// so it carries on after a restart; every item is copied, checked (size + SHA-256), switched over in the database and only
// then removed from the old place, one item at a time inside that item's lock.
import express from 'express';
import { db, getSetting, setSetting } from '../db.js';
import { ah, bad, notFound, HttpError } from '../util.js';
import { LIBRARY_DIR, MEDIA_DIR } from '../config.js';
import { libraryStatus, moveMediaFiles, withItem, locationsInfo, newItemsChoice, diskOf, itemFiles, removeLeftovers } from '../storage.js';
import { startActivity } from '../activity.js';

export const storageRouter = express.Router();

const PLACE = { appdata: 'the App Data folder', library: 'the Library folder' };
const LIB_MISSING = "The Library folder isn't set up. Map a folder to /library in the container settings first.";
const GB = 1024 ** 3;
const fmt = (b) => (b >= GB ? `${(b / GB).toFixed(1)} GB` : b >= 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);

/** { to, initiator, scope: 'all' | vault, persisted, stop, per: { [vault]: { total, done, failed, bytesTotal, bytesDone } }, lastError } */
let job = null;

function counts(vault) {
  const r = db.prepare("SELECT IFNULL(location, 'appdata') loc, COUNT(*) n, IFNULL(SUM(size), 0) bytes FROM media WHERE vault = ? GROUP BY loc").all(vault);
  const out = { appdata: { items: 0, bytes: 0 }, library: { items: 0, bytes: 0 } };
  for (const x of r) {
    const k = x.loc === 'library' ? 'library' : 'appdata';
    out[k] = { items: out[k].items + x.n, bytes: out[k].bytes + x.bytes };
  }
  return out;
}
const newItems = () => newItemsChoice();

/** what this session may see of a running move: only its own vault's items, and nothing of a move another vault started */
function progressFor(vault) {
  if (!job || (job.initiator !== vault)) return null;
  const p = job.per[vault] || { total: 0, done: 0, failed: 0, bytesTotal: 0, bytesDone: 0 };
  return { to: job.to, whole: job.scope === 'all', done: p.done, total: p.total, failed: p.failed, bytesDone: p.bytesDone, bytesTotal: p.bytesTotal, finishing: p.done >= p.total };
}
const busy = (vault) => new HttpError(409, job && job.initiator === vault ? 'A move is running. Try again when it finishes.' : 'The server is busy moving files. Try again in a few minutes.', 'move_running');

/** free space at the destination vs what the move needs (a spare margin is kept so the drive never fills right up) */
function spaceCheck(to, needed) {
  const disk = diskOf(to === 'library' ? LIBRARY_DIR : MEDIA_DIR);
  if (!disk) return { ok: true, needed, free: null, reserve: 0 };
  const reserve = Math.min(GB, Math.round(disk.total * 0.05));
  return { ok: disk.free - reserve >= needed, needed, free: disk.free, reserve };
}
async function plan(to, rows) {
  let needed = 0;
  for (const m of rows) { m._bytes = (await itemFiles(m)).bytes; needed += m._bytes; }
  return { needed, ...spaceCheck(to, needed) };
}
// disk numbers only for the main vault (a decoy session never sees server facts)
const noSpace = (to, c, main = true) => new HttpError(409, main
  ? `Not enough free space in ${PLACE[to]}: moving needs ${fmt(c.needed)}, and ${fmt(Math.max(0, c.free))} is free${c.reserve ? ` (Stash keeps ${fmt(c.reserve)} spare)` : ''}. Free up space or choose a bigger folder, then try again.`
  : 'There isn\'t enough free space on the server for this move.', 'not_enough_space');

storageRouter.get('/storage', (req, res) => {
  const main = req.vault === 'main';
  const c = counts(req.vault);
  const lib = libraryStatus();
  const pending = main && !job ? getSetting('storage.job') : null;
  res.json({
    api: 2,
    library: main ? lib : { ...lib, free: null },
    newItems: newItems(),
    counts: c,
    // where this library's media is now: one place, both ("mixed"), or (empty library) where new items go
    current: c.appdata.items && c.library.items ? 'mixed' : c.library.items ? 'library' : c.appdata.items ? 'appdata' : newItems(),
    // items the database says are in the Library folder while it isn't mapped: they can't be opened until it's back
    unreachable: !lib.ready && c.library.items ? c.library.items : 0,
    // folders, host paths and disk space are server facts: main vault only (a decoy session never sees them)
    locations: main ? locationsInfo() : null,
    moving: progressFor(req.vault),
    paused: pending ? { to: pending.to, reason: pending.to === 'library' && !lib.ready ? 'library_missing' : 'waiting' } : null,
  });
});

/** "New Items Go To" on its own (older apps and the per-item menu) */
storageRouter.put('/storage', (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');   // a server-wide setting: never from a decoy session
  const v = req.body?.newItems;
  if (v !== 'library' && v !== 'appdata') throw bad('newItems must be "library" or "appdata"');
  if (v === 'library' && !libraryStatus().ready) throw new HttpError(409, LIB_MISSING, 'library_missing');
  setSetting('storage.newItems', v);
  res.json({ ok: true, newItems: v });
});

/** one item (the app's ⋯ menu, or one step of a bulk move): re-read inside the item's lock, so a job that changed or
 *  deleted it meanwhile (encryption, reseal, permanent delete) is seen */
async function moveOne(m, to) {
  return withItem(m.id, async () => {
    const cur = db.prepare('SELECT * FROM media WHERE id = ?').get(m.id);
    if (!cur) return 0;
    const r = await moveMediaFiles(cur, to);
    if (!r) return 0;
    db.prepare('UPDATE media SET location = ? WHERE id = ?').run(to, cur.id);
    await r.commit();
    return r.bytes || 1;
  });
}

storageRouter.post('/media/:id/location', ah(async (req, res) => {
  const to = req.body?.to;
  const m = db.prepare('SELECT * FROM media WHERE id = ? AND vault = ?').get(Number(req.params.id), req.vault);
  if (!m) throw notFound();
  if (job) throw busy(req.vault);
  if (to !== 'library' && to !== 'appdata') throw bad('to must be "library" or "appdata"');
  if ((m.location || 'appdata') !== to) {
    const c = spaceCheck(to, (await itemFiles(m)).bytes);
    if (!c.ok) throw noSpace(to, c, req.vault === 'main');
  }
  const moved = !!(await moveOne(m, to));
  res.json({ ok: true, moved, location: to });
}));

/** how much a move needs and whether it fits (the confirmation shows these numbers before anything starts) */
storageRouter.get('/storage/check', ah(async (req, res) => {
  const to = req.query.to;
  if (to !== 'library' && to !== 'appdata') throw bad('to must be "library" or "appdata"');
  if (to === 'library' && !libraryStatus().ready) throw new HttpError(409, LIB_MISSING, 'library_missing');
  const main = req.vault === 'main';
  // the main vault's whole-library switch moves every vault's items; only this vault's count is shown
  const rows = db.prepare(`SELECT * FROM media WHERE ${main ? '1' : 'vault = ?'} AND IFNULL(location, 'appdata') != ?`).all(...(main ? [] : [req.vault]), to);
  const c = await plan(to, rows);
  res.json({ to, items: rows.filter((m) => m.vault === req.vault).length, needed: c.needed, free: main ? c.free : null, reserve: main ? c.reserve : null, ok: c.ok });
}));

function runJob(j, rows) {
  job = j;
  // this vault first, then any other vault's items (counted separately, never shown to it)
  rows.sort((a, b) => (a.vault === j.initiator ? 0 : 1) - (b.vault === j.initiator ? 0 : 1) || a.id - b.id);
  for (const m of rows) {
    const p = (j.per[m.vault] ||= { total: 0, done: 0, failed: 0, bytesTotal: 0, bytesDone: 0 });
    p.total++; p.bytesTotal += m._bytes || 0;
  }
  const act = startActivity(j.initiator, 'storage', j.to === 'library' ? 'Moving the library to the Library folder' : 'Moving the library to the App Data folder');
  const show = () => {
    const p = j.per[j.initiator] || { done: 0, total: 0, bytesDone: 0, bytesTotal: 0 };
    act.update({ progress: p.done / Math.max(1, p.total), detail: `${p.done} of ${p.total} · ${fmt(p.bytesDone)} of ${fmt(p.bytesTotal)}` });
  };
  show();
  (async () => {
    if (j.resumed) {
      // a restart in the middle of a switch: tidy the old copies of items that were already switched over
      for (const m of db.prepare("SELECT * FROM media WHERE IFNULL(location, 'appdata') = ?").all(j.to)) {
        if (j.stop) break;
        await withItem(m.id, async () => { const cur = db.prepare('SELECT * FROM media WHERE id = ?').get(m.id); if (cur) await removeLeftovers(cur); }).catch(() => {});
      }
    }
    for (const m of rows) {
      if (j.stop) break;
      const p = j.per[m.vault];
      try { await moveOne(m, j.to); } catch (e) { p.failed++; j.lastError = e.message; }
      p.done++; p.bytesDone += m._bytes || 0;
      show();
    }
    const p = j.per[j.initiator] || { done: 0, failed: 0 };
    const summary = j.stop ? `Stopped: ${p.done - p.failed} moved` : `${p.done - p.failed} moved${p.failed ? `, ${p.failed} couldn't be moved (${j.lastError})` : ''}`;
    if (p.failed && p.failed === p.done) act.fail(summary); else act.done(summary);
  })().catch((e) => act.fail(e)).finally(() => {
    // finished (or stopped): a switch isn't resumed any more. Items that failed stay where they were and can be moved again.
    if (j.persisted) setSetting('storage.job', null);
    if (job === j) job = null;
  });
}

/** the whole library to one place (and new items there too): main vault only, like the setting itself */
storageRouter.post('/storage/switch', ah(async (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');
  const to = req.body?.to;
  if (to !== 'library' && to !== 'appdata') throw bad('to must be "library" or "appdata"');
  if (to === 'library' && !libraryStatus().ready) throw new HttpError(409, LIB_MISSING, 'library_missing');
  if (job) throw busy(req.vault);
  const rows = db.prepare("SELECT * FROM media WHERE IFNULL(location, 'appdata') != ?").all(to);
  const c = await plan(to, rows);
  if (!c.ok) throw noSpace(to, c);
  if (job) throw busy(req.vault);   // planning took a moment
  setSetting('storage.newItems', to);
  const mine = rows.filter((m) => m.vault === 'main');
  if (!rows.length) { setSetting('storage.job', null); return res.json({ ok: true, total: 0, bytes: 0, newItems: to }); }
  setSetting('storage.job', { to, started: Date.now() });
  runJob({ to, initiator: 'main', scope: 'all', persisted: true, stop: false, per: {} }, rows);
  res.status(202).json({ ok: true, total: mine.length, bytes: mine.reduce((s, m) => s + (m._bytes || 0), 0), newItems: to });
}));

/** everything in this vault (or a list of ids), in the background, shown in Activity */
storageRouter.post('/storage/move', ah(async (req, res) => {
  const to = req.body?.to;
  if (to !== 'library' && to !== 'appdata') throw bad('to must be "library" or "appdata"');
  if (to === 'library' && !libraryStatus().ready) throw new HttpError(409, LIB_MISSING, 'library_missing');
  if (job) throw busy(req.vault);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : null;
  const rows = db.prepare("SELECT * FROM media WHERE vault = ? AND IFNULL(location, 'appdata') != ?").all(req.vault, to)
    .filter((m) => !ids || ids.includes(m.id));
  const c = await plan(to, rows);
  if (!c.ok) throw noSpace(to, c, req.vault === 'main');
  if (job) throw busy(req.vault);
  res.status(202).json({ ok: true, total: rows.length, bytes: c.needed });
  if (rows.length) runJob({ to, initiator: req.vault, scope: req.vault, persisted: false, stop: false, per: {} }, rows);
}));

storageRouter.delete('/storage/move', (req, res) => {
  if (job && job.initiator === req.vault) {
    job.stop = true;
    if (job.persisted) setSetting('storage.job', null);
  } else if (req.vault === 'main' && getSetting('storage.job')) setSetting('storage.job', null);   // a paused switch
  res.json({ ok: true });
});

/** server start: carry on with a whole-library switch that a restart (or a crash) interrupted */
export function resumeStorageSwitch() {
  const s = getSetting('storage.job');
  if (!s || job || (s.to !== 'library' && s.to !== 'appdata')) return false;
  if (s.to === 'library' && !libraryStatus().ready) { console.log('  storage: a move to the Library folder is waiting for /library to be mapped again'); return false; }
  const rows = db.prepare("SELECT * FROM media WHERE IFNULL(location, 'appdata') != ?").all(s.to);
  console.log(`  storage: resuming the move to ${PLACE[s.to]} (${rows.length} items left)`);
  plan(s.to, rows)
    .then(() => { if (!job) runJob({ to: s.to, initiator: 'main', scope: 'all', persisted: true, resumed: true, stop: false, per: {} }, rows); })
    .catch((e) => console.error('storage resume:', e.message));
  return true;
}
