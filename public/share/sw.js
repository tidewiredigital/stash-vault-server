// Stash share link viewer: plays videos while they download. The viewer page hands this worker a video's key (raw
// bytes: Safari can't pass a CryptoKey to a worker) and its view token; the <video> element then asks for /s/_v/<id>/<n>/<name> in ranges,
// and this worker fetches just the encrypted chunks those ranges need, decrypts them and answers with plain bytes.
// Nothing is stored: the keys live in this worker's memory only, and when the browser stops the worker it asks the page
// again. The file format is in viewer.js.
'use strict';
const enc = new TextEncoder();
const PREFIX = '/s/_v/';
const BATCH = 8;                 // encrypted chunks fetched per request
const OPEN_ENDED = 16 << 20;     // most bytes answered for "bytes=N-" (the player asks again for more)
const entries = new Map();       // "<id>/<n>" → { key, token, mime, name, chunk, size }

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

/** the page's description of a video → what this worker keeps (the key imported for decrypting only) */
async function toEntry(m) {
  if (!m || !m.keyRaw) return null;
  const key = await crypto.subtle.importKey('raw', m.keyRaw, 'AES-GCM', false, ['decrypt']);
  return { key, token: m.token, mime: m.mime, name: m.name, chunk: m.chunk, size: m.size };
}

self.addEventListener('message', (e) => {
  const m = e.data || {};
  if (m.t === 'add' && m.id && Number.isInteger(m.n)) {
    e.waitUntil(toEntry(m).then((x) => { if (x) entries.set(`${m.id}/${m.n}`, x); e.ports[0]?.postMessage('ok'); }));
  } else if (m.t === 'forget') {
    for (const k of [...entries.keys()]) if (k.startsWith(`${m.id}/`)) entries.delete(k);
  }
});

/** this worker may have been restarted: ask the page that's playing for the video's key again */
async function entryFor(clientId, id, n) {
  const k = `${id}/${n}`;
  if (entries.has(k)) return entries.get(k);
  const c = clientId && await self.clients.get(clientId);
  const pages = c ? [c] : await self.clients.matchAll({ type: 'window' });
  for (const p of pages) {
    const got = await new Promise((resolve) => {
      const ch = new MessageChannel();
      const timer = setTimeout(() => resolve(null), 3000);
      ch.port1.onmessage = (ev) => { clearTimeout(timer); resolve(ev.data); };
      p.postMessage({ t: 'need', id, n }, [ch.port2]);
    });
    const x = await toEntry(got).catch(() => null);
    if (x) { entries.set(k, x); return x; }
  }
  return null;
}

async function encrypted(id, n, e, from, to) {
  const r = await fetch(`/api/s/${encodeURIComponent(id)}/blob/${n}.f`, {
    headers: { 'X-Share-Token': e.token, Range: `bytes=${from}-${to}` }, credentials: 'omit', cache: 'no-store',
  });
  if (r.status !== 206 && r.status !== 200) { const err = new Error(`server ${r.status}`); err.status = r.status; throw err; }
  return new Uint8Array(await r.arrayBuffer());
}

function decryptedStream(id, n, e, start, end) {
  const stored = e.chunk + 28;
  const last = Math.ceil(e.size / e.chunk) - 1;
  const firstNeeded = Math.floor(start / e.chunk);
  const lastNeeded = Math.floor(end / e.chunk);
  const fileEnd = 16 + last * stored + (e.size - last * e.chunk) + 28 - 1;
  // fetches chunks from..from+BATCH-1; the next batch downloads while this one is decrypted and played (read-ahead)
  const fetchBatch = (from) => {
    const upto = Math.min(lastNeeded, from + BATCH - 1);
    const p = encrypted(id, n, e, 16 + from * stored, Math.min(16 + upto * stored + stored - 1, fileEnd)).then((buf) => ({ from, upto, buf }));
    p.catch(() => {});   // a read-ahead the player no longer needs may fail quietly
    return p;
  };
  let next = null;
  let i = firstNeeded;
  return new ReadableStream({
    async pull(ctrl) {
      if (i > lastNeeded) return ctrl.close();
      try {
        const cur = await (next || fetchBatch(i));
        next = cur.upto < lastNeeded ? fetchBatch(cur.upto + 1) : null;
        let pos = 0;
        for (let c = cur.from; c <= cur.upto; c++) {
          const plainLen = c === last ? e.size - c * e.chunk : e.chunk;
          const box = cur.buf.subarray(pos, pos + plainLen + 28);
          if (box.length !== plainLen + 28) throw new Error('short read');
          const ad = enc.encode(`stash-share/${id}/${n}.f/${c}/${c === last ? 1 : 0}`);
          const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: box.subarray(0, 12), additionalData: ad }, e.key, box.subarray(12)));
          const a = c === firstNeeded ? start - c * e.chunk : 0;
          const b = c === lastNeeded ? end - c * e.chunk + 1 : plain.length;
          ctrl.enqueue(plain.subarray(a, b));
          pos += plainLen + 28;
        }
        i = cur.upto + 1;
      } catch (err) { ctrl.error(err); }
    },
    cancel() { next = null; },
  });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX)) return;
  event.respondWith((async () => {
    const [id, ns] = url.pathname.slice(PREFIX.length).split('/');
    const n = Number(ns);
    if (!/^[A-Za-z0-9_-]{22}$/.test(id || '') || !Number.isInteger(n) || n < 0) return new Response('Not found', { status: 404 });
    const e = await entryFor(event.clientId || event.resultingClientId, id, n);
    if (!e) return new Response('Reload the page to play this video', { status: 403 });
    const download = url.searchParams.has('dl');
    // only ever a video (a link can't make this page's own address show a web page), and never run as one
    const mime = /^video\/[a-z0-9.+-]+$/i.test(String(e.mime || '')) ? e.mime : 'video/mp4';
    const headers = {
      'Content-Type': download ? 'application/octet-stream' : mime,
      'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
    };
    if (download) headers['Content-Disposition'] = `attachment; filename="${String(e.name || 'video').replace(/["\\\r\n]/g, '_')}"`;
    if (e.size === 0) return new Response(new Uint8Array(0), { status: 200, headers: { ...headers, 'Content-Length': '0' } });
    const range = /^bytes=(\d+)-(\d*)$/.exec(event.request.headers.get('Range') || '');
    if (!range) {
      return new Response(decryptedStream(id, n, e, 0, e.size - 1), { status: 200, headers: { ...headers, 'Content-Length': String(e.size) } });
    }
    const start = Number(range[1]);
    if (start >= e.size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${e.size}` } });
    const end = range[2] ? Math.min(Number(range[2]), e.size - 1) : Math.min(e.size - 1, start + OPEN_ENDED - 1);
    return new Response(decryptedStream(id, n, e, start, end), {
      status: 206,
      headers: { ...headers, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${e.size}` },
    });
  })());
});
