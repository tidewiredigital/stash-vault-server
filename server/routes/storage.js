// Where the library's files live: App Data (/config/media, usually the cache drive) or the Library folder
// (/library, a folder on the array). New items follow a setting; existing items can be moved either way.
import express from 'express';
import { db, getSetting, setSetting } from '../db.js';
import { ah, bad, notFound, HttpError } from '../util.js';
import { libraryStatus, moveMediaFiles, withItem } from '../storage.js';
import { startActivity } from '../activity.js';

export const storageRouter = express.Router();

let bulk = null; // { vault, to, done, total, failed, stop }

function counts(vault) {
  const r = db.prepare("SELECT IFNULL(location, 'appdata') loc, COUNT(*) n, IFNULL(SUM(size), 0) bytes FROM media WHERE vault = ? GROUP BY loc").all(vault);
  const out = { appdata: { items: 0, bytes: 0 }, library: { items: 0, bytes: 0 } };
  for (const x of r) out[x.loc === 'library' ? 'library' : 'appdata'] = { items: x.n, bytes: x.bytes };
  return out;
}

storageRouter.get('/storage', (req, res) => {
  res.json({
    library: libraryStatus(),
    newItems: getSetting('storage.newItems') === 'library' ? 'library' : 'appdata',
    counts: counts(req.vault),
    moving: bulk && bulk.vault === req.vault ? { to: bulk.to, done: bulk.done, total: bulk.total, failed: bulk.failed } : null,
  });
});

storageRouter.put('/storage', (req, res) => {
  if (req.vault !== 'main') throw new HttpError(404, 'Not found');   // a server-wide setting: never from a decoy session
  const v = req.body?.newItems;
  if (v !== 'library' && v !== 'appdata') throw bad('newItems must be "library" or "appdata"');
  if (v === 'library' && !libraryStatus().ready) throw new HttpError(409, "The Library folder isn't set up. Map a folder to /library in the container settings first.", 'library_missing');
  setSetting('storage.newItems', v);
  res.json({ ok: true, newItems: v });
});

/** one item (the app's ⋯ menu, or one step of a bulk move): re-read inside the item's lock, so a job that changed or
 *  deleted it meanwhile (encryption, reseal, permanent delete) is seen */
async function moveOne(m, to) {
  return withItem(m.id, async () => {
    const cur = db.prepare('SELECT * FROM media WHERE id = ?').get(m.id);
    if (!cur) return false;
    const r = await moveMediaFiles(cur, to);
    if (!r) return false;
    db.prepare('UPDATE media SET location = ? WHERE id = ?').run(to, cur.id);
    await r.commit();
    return true;
  });
}

storageRouter.post('/media/:id/location', ah(async (req, res) => {
  const to = req.body?.to;
  const m = db.prepare('SELECT * FROM media WHERE id = ? AND vault = ?').get(Number(req.params.id), req.vault);
  if (!m) throw notFound();
  if (bulk) throw new HttpError(409, 'A move is running. Try again when it finishes.');
  const moved = await moveOne(m, to);
  res.json({ ok: true, moved, location: to });
}));

/** everything (or a list of ids), in the background, shown in Activity */
storageRouter.post('/storage/move', ah(async (req, res) => {
  const to = req.body?.to;
  if (to !== 'library' && to !== 'appdata') throw bad('to must be "library" or "appdata"');
  if (to === 'library' && !libraryStatus().ready) throw new HttpError(409, "The Library folder isn't set up. Map a folder to /library in the container settings first.", 'library_missing');
  if (bulk) throw new HttpError(409, 'A move is running. Try again when it finishes.');
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : null;
  const rows = db.prepare("SELECT * FROM media WHERE vault = ? AND IFNULL(location, 'appdata') != ?").all(req.vault, to)
    .filter((m) => !ids || ids.includes(m.id));
  const job = { vault: req.vault, to, done: 0, total: rows.length, failed: 0, stop: false };
  bulk = job;
  res.status(202).json({ ok: true, total: rows.length });
  const act = startActivity(req.vault, 'storage', to === 'library' ? 'Moving the library to the Library folder' : 'Moving the library to App Data');
  (async () => {
    let lastError = '';
    for (const m of rows) {
      if (job.stop) break;
      try { await moveOne(m, to); } catch (e) { job.failed++; lastError = e.message; }
      job.done++;
      act.update({ progress: job.done / Math.max(1, job.total), detail: `${job.done} of ${job.total}` });
    }
    const summary = `${job.done - job.failed} moved${job.failed ? `, ${job.failed} couldn't be moved (${lastError})` : ''}`;
    if (job.failed && job.failed === job.done) act.fail(summary); else act.done(summary);
  })().finally(() => { bulk = null; });
}));

storageRouter.delete('/storage/move', (req, res) => {
  if (bulk && bulk.vault === req.vault) bulk.stop = true;
  res.json({ ok: true });
});
