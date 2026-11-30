// Stash decryption worker.
// Photos and videos backed up from the iPhone are end-to-end encrypted: the server only has ciphertext.
// When you unlock with your recovery key, the page gives the backup key to this worker, which decrypts those items
// here, in your browser, as the page loads them (thumbnails, photos, videos with seeking, downloads).
// The key is kept in memory only; it's gone when you lock, close the tab, or the browser stops this worker.

let key = null;              // CryptoKey (AES-GCM, decrypt only)
const waiting = [];
const headers = new Map();   // media id → parsed file header

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.type === 'key' && d.raw) {
    crypto.subtle.importKey('raw', d.raw, 'AES-GCM', false, ['decrypt']).then((k) => { key = k; waiting.splice(0).forEach((f) => f(k)); });
  }
  if (d.type === 'lock') { key = null; headers.clear(); }
});

/** the key, asking an open Stash page for it if this worker was restarted */
async function getKey() {
  if (key) return key;
  const pages = await self.clients.matchAll({ type: 'window' });
  if (!pages.length) return null;
  pages.forEach((c) => c.postMessage({ type: 'need-key' }));
  return new Promise((done) => { waiting.push(done); setTimeout(() => done(key), 2500); });
}

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== self.location.origin || e.request.method !== 'GET') return;
  const m = /^\/api\/media\/(\d+)\/(thumb|display|file)$/.exec(u.pathname);
  if (!m || u.searchParams.get('raw') === '1') return;
  e.respondWith(handle(e.request, m[1], m[2], u));
});

// what we answer for decrypted items: the type comes from the (untrusted) item itself, so only media types are
// kept, and the browser is told not to guess and never to run anything in it if it's opened on its own
const safeMime = (m) => (/^(image|video|audio)\/[\w.+-]+$/i.test(m || '') ? m : 'application/octet-stream');
const SAFE = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'" };

async function handle(req, id, kind, u) {
  const r = await fetch(req);
  if (r.headers.get('X-Stash-Sealed') !== '1') return r;
  const k = await getKey();
  if (!k) return r;   // locked: the lock picture / message stays
  const mime = safeMime(r.headers.get('X-Stash-Mime'));
  try {
    if (kind === 'thumb') {
      const buf = await fetchOk(`/api/media/${id}/thumb?raw=1`);
      return new Response(await decryptAll(buf, k), { headers: { ...SAFE, 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } });
    }
    const range = req.headers.get('Range');
    if (kind === 'file' && (range || /^(video|audio)\//.test(mime))) return await rangeResponse(id, range, mime, k);
    const buf = await fetchOk(`/api/media/${id}/blob`);
    const h = { ...SAFE, 'Content-Type': mime, 'Cache-Control': 'no-store' };
    if (u.searchParams.get('download') === '1') h['Content-Disposition'] = 'attachment';
    return new Response(await decryptAll(buf, k), { headers: h });
  } catch (err) {
    return new Response(`Couldn't decrypt this item: ${err.message}`, { status: 500, headers: { ...SAFE, 'Content-Type': 'text/plain' } });
  }
}

async function fetchOk(url, init) {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`server answered ${r.status}`);
  return r.arrayBuffer();
}

// ---- the "STE1"/"STE2" format (same as the iPhone app) ----
function parseHeader(b) {
  if (b.length < 16) throw new Error('not a Stash file');
  const magic = String.fromCharCode(b[0], b[1], b[2], b[3]);
  const v2 = magic === 'STE2';
  if (!v2 && magic !== 'STE1') throw new Error('not a Stash file');
  const hlen = v2 ? 32 : 16;
  if (b.length < hlen) throw new Error('not a Stash file');
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const chunk = dv.getUint32(4, true);
  const size = Number(dv.getBigUint64(8, true));
  if (!chunk || chunk > 64 * 1024 * 1024) throw new Error('not a Stash file');
  return { v2, hlen, chunk, size, header: b.slice(0, hlen), chunks: size === 0 ? 0 : Math.ceil(size / chunk) };
}
const sealedLen = (h, i) => (i === h.chunks - 1 ? h.size - i * h.chunk : h.chunk) + 28;
function aad(h, i) {
  const a = new Uint8Array(h.hlen + 5);
  a.set(h.header);
  new DataView(a.buffer).setUint32(h.hlen, i, true);
  a[h.hlen + 4] = i === h.chunks - 1 ? 1 : 0;
  return a;
}
async function openChunk(h, i, bytes, k) {
  if (bytes.length !== sealedLen(h, i)) throw new Error('the file is incomplete');
  const p = { name: 'AES-GCM', iv: bytes.slice(0, 12) };
  if (h.v2) p.additionalData = aad(h, i);
  return new Uint8Array(await crypto.subtle.decrypt(p, k, bytes.slice(12)));
}
async function decryptAll(buf, k) {
  const b = new Uint8Array(buf);
  const h = parseHeader(b);
  const stored = h.chunk + 28;
  const out = new Uint8Array(h.size);
  let pos = 0;
  for (let i = 0; i < h.chunks; i++) {
    const s = h.hlen + i * stored;
    const p = await openChunk(h, i, b.subarray(s, s + sealedLen(h, i)), k);
    out.set(p, pos); pos += p.length;
  }
  return out;
}
async function headerFor(id) {
  if (headers.has(id)) return headers.get(id);
  const h = parseHeader(new Uint8Array(await fetchOk(`/api/media/${id}/blob`, { headers: { Range: 'bytes=0-31' } })));
  headers.set(id, h);
  return h;
}
/** a byte range of a sealed video: fetch just the pieces it falls in, decrypt them, answer 206 */
async function rangeResponse(id, range, mime, k) {
  const h = await headerFor(id);
  if (h.size === 0) return new Response(new Uint8Array(0), { headers: { ...SAFE, 'Content-Type': mime } });
  let start = 0; let end = h.size - 1;
  const m = /bytes=(\d*)-(\d*)/.exec(range || '');
  if (m) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), h.size - 1); }
    else if (m[2]) { start = Math.max(0, h.size - Number(m[2])); }
  }
  if (start >= h.size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${h.size}` } });
  end = Math.min(end, start + 8 * 1024 * 1024 - 1);   // up to 8 MB per answer; the player asks for more
  const first = Math.floor(start / h.chunk); const last = Math.floor(end / h.chunk);
  const stored = h.chunk + 28;
  const from = h.hlen + first * stored;
  const to = h.hlen + last * stored + sealedLen(h, last) - 1;
  const b = new Uint8Array(await fetchOk(`/api/media/${id}/blob`, { headers: { Range: `bytes=${from}-${to}` } }));
  const parts = [];
  for (let i = first; i <= last; i++) { const s = (i - first) * stored; parts.push(await openChunk(h, i, b.subarray(s, s + sealedLen(h, i)), k)); }
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  const off = start - first * h.chunk;
  const body = all.subarray(off, off + (end - start + 1));
  return new Response(body, { status: 206, headers: {
    ...SAFE, 'Content-Type': mime, 'Content-Range': `bytes ${start}-${end}/${h.size}`, 'Content-Length': String(body.length), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
  } });
}
