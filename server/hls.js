// HLS (.m3u8) downloading for media extraction. Every request (playlists, keys, init segments, segments)
// goes through the caller's fetch functions, which run the network guard on each URL and redirect hop —
// ffmpeg never sees a remote address, it only remuxes the local result.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// One pass over the line, no backtracking pattern: a hostile playlist with a giant attribute used to make the old
// pattern take minutes (the whole server waits while it runs).
export function parseAttrs(text) {
  const out = {};
  const s = String(text).slice(0, 16_384);
  let i = 0;
  while (i < s.length) {
    const eq = s.indexOf('=', i);
    if (eq < 0) break;
    const key = s.slice(i, eq).trim();
    let val; let next;
    if (s[eq + 1] === '"') {
      const q = s.indexOf('"', eq + 2);
      val = s.slice(eq + 2, q < 0 ? s.length : q);
      const c = q < 0 ? -1 : s.indexOf(',', q);
      next = c < 0 ? s.length : c + 1;
    } else {
      const c = s.indexOf(',', eq + 1);
      val = s.slice(eq + 1, c < 0 ? s.length : c);
      next = c < 0 ? s.length : c + 1;
    }
    if (/^[A-Z0-9-]{1,64}$/.test(key)) out[key] = val;
    i = next;
  }
  return out;
}

const resolve = (u, base) => new URL(u, base).href;
const lines = (text) => String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

export const isMaster = (text) => /#EXT-X-STREAM-INF/i.test(text);

/** master playlist → { url, audioUrl? } of the highest-BANDWIDTH variant */
export function pickVariant(text, base) {
  const ls = lines(text);
  const variants = []; const audio = [];
  // the next line that isn't a comment, worked out once from the end (looking ahead from every tag was slow on purpose-made playlists)
  const nextUri = new Array(ls.length + 1).fill(ls.length);
  for (let k = ls.length - 1; k >= 0; k--) nextUri[k] = ls[k].startsWith('#') ? nextUri[k + 1] : k;
  for (let i = 0; i < ls.length; i++) {
    const l = ls[i];
    if (l.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttrs(l.slice(18));
      const j = nextUri[i + 1];
      if (j < ls.length) variants.push({ bw: Number(a.BANDWIDTH) || Number(a['AVERAGE-BANDWIDTH']) || 0, url: resolve(ls[j], base), audio: a.AUDIO || null });
    } else if (l.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(l.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) audio.push({ group: a['GROUP-ID'], url: resolve(a.URI, base), def: a.DEFAULT === 'YES' });
    }
  }
  if (!variants.length) throw new Error('No streams in the playlist');
  const best = variants.sort((x, y) => y.bw - x.bw)[0];
  let audioUrl = null;
  if (best.audio) {
    const g = audio.filter((x) => x.group === best.audio);
    audioUrl = (g.find((x) => x.def) || g[0])?.url || null;
  }
  return { url: best.url, audioUrl };
}

function parseRange(s, lastEnd) {
  const [len, off] = String(s).split('@').map(Number);
  const start = Number.isFinite(off) ? off : lastEnd || 0;
  return { start, end: start + len - 1 };
}

/** media playlist → { segments: [{ url, seq, key, map, range }], live } */
export function parseMediaPlaylist(text, base) {
  const ls = lines(text);
  if (ls[0] !== '#EXTM3U') throw new Error('Not an HLS playlist');
  let seq = 0; let key = null; let map = null; let pendingRange = null;
  const lastEnd = new Map();
  const segments = [];
  let ended = false;
  for (const l of ls) {
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = Number(l.slice(22)) || 0;
    else if (l.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(l.slice(11));
      if (!a.METHOD || a.METHOD === 'NONE') key = null;
      else if (a.METHOD === 'AES-128') {
        if (!a.URI) throw new Error('Encrypted stream without a key address');
        key = { url: resolve(a.URI, base), iv: a.IV || null };
      } else throw new Error(`Protected stream (${a.METHOD}) can't be saved`);
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(l.slice(11));
      const url = resolve(a.URI, base);
      map = { url, key, range: a.BYTERANGE ? parseRange(a.BYTERANGE, 0) : null };
    } else if (l.startsWith('#EXT-X-BYTERANGE:')) pendingRange = l.slice(17);
    else if (l.startsWith('#EXT-X-ENDLIST')) ended = true;
    else if (!l.startsWith('#')) {
      const url = resolve(l, base);
      let range = null;
      if (pendingRange) { range = parseRange(pendingRange, lastEnd.get(url)); lastEnd.set(url, range.end + 1); }
      segments.push({ url, seq: seq++, key, map, range });
      pendingRange = null;
    }
  }
  if (!segments.length) throw new Error('The playlist has no segments');
  return { segments, live: !ended };
}

export function ivFor(key, seq) {
  if (key.iv) {
    const hex = key.iv.replace(/^0x/i, '').padStart(32, '0');
    const b = Buffer.from(hex, 'hex');
    if (b.length !== 16) throw new Error('Bad stream IV');
    return b;
  }
  const b = Buffer.alloc(16);
  b.writeBigUInt64BE(BigInt(seq), 8);
  return b;
}

export function decrypt(buf, keyBytes, iv) {
  const d = crypto.createDecipheriv('aes-128-cbc', keyBytes, iv);
  return Buffer.concat([d.update(buf), d.final()]);
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  }));
}

/**
 * Download one media playlist into a single local file.
 * io: { fetchBuf(url, { range, maxBytes }) → Buffer, signal, maxBytes, onProgress(done, total), concurrency }
 * Returns { file, fmp4, bytes }.
 */
export async function downloadMediaPlaylist(text, base, outFile, io) {
  const { segments } = parseMediaPlaylist(text, base);
  const keys = new Map();
  const getKey = async (k) => {
    if (!keys.has(k.url)) keys.set(k.url, io.fetchBuf(k.url, { maxBytes: 1024 }).then((b) => { if (b.length !== 16) throw new Error('Bad stream key'); return b; }));
    return keys.get(k.url);
  };
  const dir = `${outFile}.parts`;
  await fs.promises.mkdir(dir, { recursive: true });
  let total = 0; let done = 0;
  const addBytes = (n) => { total += n; if (total > io.maxBytes) throw new Error('Too large'); };
  try {
    await pool(segments, io.concurrency || 4, async (s, k) => {
      if (io.signal?.aborted) throw io.signal.reason || new Error('Cancelled');
      let buf = await io.fetchBuf(s.url, { range: s.range, maxBytes: io.maxBytes });
      if (s.key) buf = decrypt(buf, await getKey(s.key), ivFor(s.key, s.seq));
      addBytes(buf.length);
      await fs.promises.writeFile(path.join(dir, String(k)), buf);
      io.onProgress?.(++done, segments.length);
    });
    // init segments (fMP4) go in front of the segments that use them
    const maps = new Map();
    const mapBuf = async (m, seq) => {
      if (!maps.has(m)) {
        let b = await io.fetchBuf(m.url, { range: m.range, maxBytes: 50 * 1024 * 1024 });
        if (m.key) b = decrypt(b, await getKey(m.key), ivFor(m.key, seq));
        maps.set(m, b);
      }
      return maps.get(m);
    };
    const out = fs.createWriteStream(outFile);
    out.on('error', () => {}); // errors (a full disk) come back through write/end; unhandled they'd kill the server
    const write = (b) => new Promise((ok, no) => out.write(b, (e) => (e ? no(e) : ok())));
    try {
      let curMap = null;
      for (let k = 0; k < segments.length; k++) {
        const s = segments[k];
        if (s.map && s.map !== curMap) { curMap = s.map; await write(await mapBuf(s.map, s.seq)); }
        await write(await fs.promises.readFile(path.join(dir, String(k))));
      }
    } finally { await new Promise((r) => out.end(r)); }
    if (out.errored) throw out.errored;
    return { file: outFile, fmp4: segments.some((s) => s.map), bytes: total };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
