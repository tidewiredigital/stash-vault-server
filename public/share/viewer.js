// Stash share link viewer. Everything is decrypted here, in the browser, with the key from the link's #fragment
// (browsers never send the fragment to a server). The server only hands out encrypted bytes.
//
// Format (must match the app, ShareLinks.swift):
//   content key = HKDF-SHA256(ikm = linkKey [|| PBKDF2-SHA256(password, salt, iterations)], salt "stash-share-v1", info = link id)
//   open proof  = HKDF-SHA256(ikm = linkKey, salt "stash-share-open-v1", info = link id), sent as X-Share-Proof
//   pw proof    = HKDF-SHA256(ikm = linkKey || PBKDF2(...), salt "stash-share-pw-v1", info = link id), sent as X-Share-Check
//   (the server keeps only SHA-256 hashes of the two proofs, so it can check them but can't make them or the key)
//   manifest    = nonce(12) | AES-256-GCM ciphertext+tag, associated data "stash-share-manifest/<id>"
//   each file   = "STS1" | chunk size u32 LE | plain size u64 LE | chunks of nonce(12) | ciphertext | tag(16),
//                 chunk i bound to "stash-share/<id>/<name>/<i>/<1 if last else 0>"
// Videos stream through a service worker (sw.js) that decrypts only the chunks being played, so they can be as big as
// a link allows; browsers without one fall back to decrypting the whole video in memory (up to 512 MB).
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const enc = new TextEncoder();
  const MAX_VIDEO = 512 * 1024 * 1024;
  const id = (location.pathname.split('/')[2] || '').trim();
  const fragment = location.hash.slice(1);
  let token = null; let key = null; let manifest = null;
  const urls = new Map(); // "<n>.t" / "<n>.f" → object URL
  const streams = new Map(); // n → what the service worker needs to play video n

  // ---------- streaming videos ----------
  let swReady = null;
  function startWorker() {
    if (!('serviceWorker' in navigator) || !window.ReadableStream) return;
    swReady = navigator.serviceWorker.register('/s/sw.js', { scope: '/s/' }).then(async () => {
      if (navigator.serviceWorker.controller) return true;
      // a first visit: the worker takes over this page as soon as it's running
      return new Promise((resolve) => {
        const t = setTimeout(() => resolve(!!navigator.serviceWorker.controller), 6000);
        navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(t); resolve(true); }, { once: true });
      });
    }).catch(() => false);
    // the browser restarted the worker: it asks again for a video's key
    navigator.serviceWorker.addEventListener('message', (e) => {
      const m = e.data || {};
      if (m.t === 'need' && m.id === id && e.ports[0]) e.ports[0].postMessage(streams.get(m.n) || null);
    });
    navigator.serviceWorker.startMessages();   // listening with addEventListener doesn't start delivery by itself
  }
  async function streamUrl(i, it) {
    if (!swReady || !(await swReady) || !navigator.serviceWorker.controller) return null;
    if (!streams.has(i)) {
      const r = await api(`/blob/${i}.f`, { headers: { 'X-Share-Token': token, Range: 'bytes=0-15' } });
      const h = new DataView(await r.arrayBuffer());
      if (h.byteLength < 16 || h.getUint32(0, false) !== 0x53545331) throw new Error('Damaged file');
      const chunk = h.getUint32(4, true);
      const size = h.getUint32(8, true) + h.getUint32(12, true) * 2 ** 32;
      if (!chunk || chunk > 64 * 1024 * 1024) throw new Error('Damaged file');
      // raw bytes: Safari drops a CryptoKey sent to a worker
      const keyRaw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
      streams.set(i, { keyRaw, token, mime: it.mime || 'video/mp4', name: it.name || `video-${i + 1}.mp4`, chunk, size });
    }
    const e = streams.get(i);
    await new Promise((resolve) => {
      const ch = new MessageChannel(); const t = setTimeout(resolve, 2000);
      ch.port1.onmessage = () => { clearTimeout(t); resolve(); };
      navigator.serviceWorker.controller.postMessage({ t: 'add', id, n: i, ...e }, [ch.port2]);
    });
    return `/s/_v/${id}/${i}/${encodeURIComponent(e.name)}`;
  }

  function status(text, isErr) {
    const s = $('status');
    s.hidden = !text; s.textContent = text || ''; s.classList.toggle('err', !!isErr);
    // "Decrypted in your browser…" means nothing under an error like "This link was turned off"
    const foot = document.querySelector('footer'); if (foot) foot.hidden = !!(text && isErr);
  }
  function b64url(s) {
    const t = s.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(t + '==='.slice((t.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function concat(a, b) { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; }
  function human(n) { const u = ['B', 'KB', 'MB', 'GB']; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${u[i]}`; }
  function when(ms) {
    const d = ms - Date.now(); if (d <= 0) return 'now';
    const h = d / 3600000; if (h < 1) return `in ${Math.max(1, Math.round(d / 60000))} min`;
    if (h < 48) return `in ${Math.round(h)} hours`; return `in ${Math.round(h / 24)} days`;
  }

  async function api(path, opts = {}) {
    const r = await fetch(`/api/s/${encodeURIComponent(id)}${path}`, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', ...opts });
    if (!r.ok) {
      let msg = `The server answered ${r.status}`;
      try { const j = await r.json(); if (j.error) msg = j.error; } catch { /* not json */ }
      const e = new Error(msg); e.status = r.status; throw e;
    }
    return r;
  }

  async function keyMaterial(linkKey, password, kdf) {
    if (!kdf) return linkKey;
    const pw = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: b64url(kdf.salt), iterations: kdf.iterations }, pw, 256);
    return concat(linkKey, new Uint8Array(bits));
  }
  async function deriveKey(ikm) {
    const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('stash-share-v1'), info: enc.encode(id) },
      base, { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
  }
  async function proof(ikm, label) {
    const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode(label), info: enc.encode(id) }, base, 256);
    return btoa(String.fromCharCode(...new Uint8Array(bits))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function openManifest(k, sealed) {
    let plain;
    try { plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: enc.encode(`stash-share-manifest/${id}`) }, k, sealed.subarray(12)); }
    catch { throw new Error('The key in this link doesn\'t open it. Copy the whole link and try again.'); }
    return JSON.parse(new TextDecoder().decode(plain));
  }

  async function decryptFile(name, buf) {
    const b = new Uint8Array(buf);
    const dv = new DataView(buf);
    if (b.length < 16 || String.fromCharCode(b[0], b[1], b[2], b[3]) !== 'STS1') throw new Error('Damaged file');
    const chunk = dv.getUint32(4, true);
    const size = dv.getUint32(8, true) + dv.getUint32(12, true) * 2 ** 32;
    if (!chunk || chunk > 64 * 1024 * 1024) throw new Error('Damaged file');
    const n = size === 0 ? 0 : Math.ceil(size / chunk);
    const out = new Uint8Array(size);
    let pos = 16;
    for (let i = 0; i < n; i++) {
      const plainLen = i === n - 1 ? size - i * chunk : chunk;
      const stored = plainLen + 28;
      if (pos + stored > b.length) throw new Error('This file is incomplete');
      const ad = enc.encode(`stash-share/${id}/${name}/${i}/${i === n - 1 ? 1 : 0}`);
      const p = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(pos, pos + 12), additionalData: ad }, key, b.subarray(pos + 12, pos + stored));
      out.set(new Uint8Array(p), i * chunk);
      pos += stored;
    }
    if (pos !== b.length) throw new Error('Damaged file');
    return out;
  }

  async function fetchPiece(name, onProgress) {
    const r = await api(`/blob/${name}`, { headers: { 'X-Share-Token': token } });
    const total = Number(r.headers.get('Content-Length')) || 0;
    if (!onProgress || !r.body || !total) return r.arrayBuffer();
    const reader = r.body.getReader(); const buf = new Uint8Array(total); let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (got + value.length > total) throw new Error('Damaged file');
      buf.set(value, got); got += value.length; onProgress(got / total);
    }
    return buf.buffer;
  }

  async function objectUrl(name, mime, onProgress) {
    if (urls.has(name)) return urls.get(name);
    const plain = await decryptFile(name, await fetchPiece(name, onProgress));
    const u = URL.createObjectURL(new Blob([plain], { type: mime }));
    urls.set(name, u);
    return u;
  }

  // ---------- grid ----------
  function renderGrid() {
    const grid = $('grid');
    grid.textContent = '';
    manifest.items.forEach((it, i) => {
      const t = document.createElement('button');
      t.type = 'button'; t.className = 'tile'; t.setAttribute('aria-label', it.name || `Item ${i + 1}`);
      const ph = document.createElement('div'); ph.className = 'ph'; ph.textContent = 'Loading…'; t.append(ph);
      if (it.kind === 'video') {
        const badge = document.createElement('span'); badge.className = 'badge';
        badge.textContent = it.dur ? `▶ ${Math.floor(it.dur / 60)}:${String(Math.round(it.dur % 60)).padStart(2, '0')}` : '▶ Video';
        t.append(badge);
      }
      t.addEventListener('click', () => show(i));
      grid.append(t);
      it.tile = t; it.ph = ph;
    });
    // thumbnails a few at a time
    let next = 0;
    const worker = async () => {
      while (next < manifest.items.length) {
        const i = next++; const it = manifest.items[i];
        const name = it.thumb ? `${i}.t` : it.kind !== 'video' ? `${i}.f` : null;
        if (!name) { it.ph.textContent = 'Video'; continue; }
        try {
          const u = await objectUrl(name, it.thumb ? 'image/jpeg' : it.mime);
          const img = new Image(); img.alt = ''; img.src = u; img.decoding = 'async';
          it.tile.insertBefore(img, it.ph); it.ph.remove();
        } catch (e) { it.ph.textContent = e.status === 403 ? 'Reload to view' : 'Can\'t open'; }
      }
    };
    for (let w = 0; w < 4; w++) worker();
  }

  // ---------- one item, full size ----------
  let current = -1;
  async function show(i) {
    if (i < 0 || i >= manifest.items.length) return;
    current = i;
    const it = manifest.items[i];
    const body = $('lbbody');
    $('lightbox').hidden = false;
    $('lbname').textContent = it.name || '';
    $('lbsave').removeAttribute('href');
    body.textContent = '';
    if (it.kind === 'video') {
      let u = null;
      try { u = await streamUrl(i, it); } catch (e) {
        if (current !== i) return;
        const p = document.createElement('p'); p.className = 'muted';
        p.textContent = e.status === 403 ? 'This view has timed out. Reload the page to open the link again.' : `Couldn't open this video: ${e.message}`;
        body.append(p); return;
      }
      if (current !== i) return;
      if (u) {
        const v = document.createElement('video'); v.controls = true; v.playsInline = true; v.autoplay = true; v.preload = 'metadata';
        v.addEventListener('error', () => {
          if (current !== i) return;
          const p = document.createElement('p'); p.className = 'muted';
          p.textContent = 'This browser can\'t play this video. Use Save to download it and play it on your device.';
          body.append(p);
        });
        v.src = u; body.append(v);
        $('lbsave').href = `${u}?dl=1`; $('lbsave').download = it.name || `video-${i + 1}.mp4`;
        return;
      }
      if (it.size > MAX_VIDEO) {
        const p = document.createElement('p'); p.className = 'muted';
        p.textContent = 'This browser can\'t open videos this big. Open the link in Safari, Chrome, Edge or Firefox.'; body.append(p); return;
      }
    }
    const wrap = document.createElement('div'); wrap.className = 'muted';
    const label = document.createElement('p'); label.textContent = it.kind === 'video' ? `Decrypting video (${human(it.size || 0)})…` : 'Decrypting…';
    const bar = document.createElement('progress'); bar.max = 1; bar.value = 0;
    wrap.append(label, bar); body.append(wrap);
    try {
      const u = await objectUrl(`${i}.f`, it.mime, (p) => { bar.value = p; });
      if (current !== i) return;
      body.textContent = '';
      let el;
      if (it.kind === 'video') { el = document.createElement('video'); el.controls = true; el.playsInline = true; el.autoplay = true; }
      else { el = document.createElement('img'); el.alt = it.name || ''; }
      el.src = u; body.append(el);
      $('lbsave').href = u; $('lbsave').download = it.name || `item-${i + 1}`;
    } catch (e) {
      if (current !== i) return;
      label.textContent = e.status === 403 ? 'This view has timed out. Reload the page to open the link again.' : `Couldn't open this item: ${e.message}`;
      bar.remove();
    }
  }
  function closeBox() {
    $('lightbox').hidden = true; current = -1;
    const v = $('lbbody').querySelector('video'); if (v) v.pause();
    $('lbbody').textContent = '';
  }

  // ---------- start ----------
  async function reveal(info, ikm, sealed) {
    key = await deriveKey(ikm);
    manifest = await openManifest(key, sealed);
    if (!Array.isArray(manifest.items)) throw new Error('Damaged link');
    $('pw').hidden = true;
    $('title').textContent = manifest.title || 'Shared with you';
    document.title = manifest.title || 'Shared with you';
    const n = manifest.items.length;
    $('sub').textContent = `${n} item${n === 1 ? '' : 's'} · link ends ${when(info.expiresAt)}`;
    status('');
    renderGrid();
  }

  // the server hands out the (encrypted) contents only to someone who shows it the key, and the password if there is
  // one; a wrong password uses up no view
  async function fetchManifest(linkKey, ikm) {
    const headers = { 'X-Share-Proof': await proof(linkKey, 'stash-share-open-v1') };
    if (ikm !== linkKey) headers['X-Share-Check'] = await proof(ikm, 'stash-share-pw-v1');
    const j = await (await api('/open', { method: 'POST', headers })).json();
    token = j.token;
    return b64url(j.manifest.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  }

  async function open(info, linkKey) {
    if (!info.kdf) {
      status('Opening…');
      return reveal(info, linkKey, await fetchManifest(linkKey, linkKey));
    }
    status('');
    $('pw').hidden = false; $('pwinput').focus();
    $('pw').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('pwerr').hidden = true;
      const btn = $('pw').querySelector('button'); btn.disabled = true;
      try {
        const ikm = await keyMaterial(linkKey, $('pwinput').value, info.kdf);
        let sealed;
        try { sealed = await fetchManifest(linkKey, ikm); } catch (err) {
          if (err.status === 401) { $('pwerr').hidden = false; return; }
          $('pw').hidden = true; status(err.message, true); return;
        }
        await reveal(info, ikm, sealed);
      } catch { $('pwerr').hidden = false; } finally { btn.disabled = false; }
    });
  }

  async function start() {
    startWorker();
    $('lbclose').addEventListener('click', closeBox);
    $('lbprev').addEventListener('click', () => show(current - 1));
    $('lbnext').addEventListener('click', () => show(current + 1));
    document.addEventListener('keydown', (e) => {
      if ($('lightbox').hidden) return;
      if (e.key === 'Escape') closeBox(); else if (e.key === 'ArrowLeft') show(current - 1); else if (e.key === 'ArrowRight') show(current + 1);
    });
    if (!/^[A-Za-z0-9_-]{22}$/.test(id)) return status('This link isn\'t complete. Ask for it to be sent again.', true);
    if (!/^[A-Za-z0-9_-]{43}$/.test(fragment)) return status('This link is missing its key (the part after #). Copy the whole link and try again.', true);
    if (!window.crypto || !crypto.subtle) return status('This page has to be opened over https:// to decrypt. Ask for a link that starts with https://', true);
    const linkKey = b64url(fragment);
    let info;
    try { info = await (await api('')).json(); } catch (e) { return status(e.message, true); }
    if (info.viewsLeft != null) {
      // a limited link: nothing is used up until you choose to look (a preview of the link doesn't count)
      $('gatetext').textContent = info.viewsLeft === 1 ? 'This link can be opened one more time.' : `This link can be opened ${info.viewsLeft} more times.`;
      $('gate').hidden = false; status('');
      $('gatebtn').addEventListener('click', async () => {
        $('gate').hidden = true;
        try { await open(info, linkKey); } catch (e) { status(e.message, true); }
      }, { once: true });
      return;
    }
    try { await open(info, linkKey); } catch (e) { status(e.message || 'Couldn\'t open this link', true); }
  }
  start();
})();
