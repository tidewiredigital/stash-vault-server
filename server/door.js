// The share door (2.13): how people outside your home open a share link made for anyone.
//
// It is a second, tiny web server that only ever answers those links (their viewer page and encrypted pieces); your
// library, sign-in page and settings don't exist there. It listens on this container's loopback only, so nothing on your
// network (or a router port) reaches it; a Cloudflare quick tunnel (cloudflared, an outgoing connection) gives it a
// temporary https://….trycloudflare.com address. Nothing to set up: no account, no router, no domain.
//
// It is open only while at least one link for anyone is alive, and shuts (tunnel and server) within half a minute of the
// last one ending. Every time it opens it gets a new random address, so an old address leads nowhere.
// Cloudflare only ever carries encrypted bytes: the key is the link's #fragment, which browsers never send.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const BIN = process.env.CLOUDFLARED_PATH || 'cloudflared';
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const START_TIMEOUT = 45_000;

let app = null;
let wanted = () => false;
let server = null;   // the door's web server (127.0.0.1, random port)
let tunnel = null;   // the cloudflared process
let url = null;      // the address while open
let opening = null;  // a pending open()
let retryAt = 0;     // after a failed tunnel, don't hammer Cloudflare
let failures = 0;
let hasBin = null;

export function configure(o) { app = o.app; wanted = o.wanted; }

/** whether this server can open the door (the tunnel program is installed) */
export function available() {
  if (hasBin === null) {
    try { hasBin = spawnSync(BIN, ['--version'], { timeout: 10_000, stdio: 'ignore' }).status === 0; } catch { hasBin = false; }
  }
  return hasBin;
}

/** the door's address while it's open */
export const address = () => url;

function listen() {
  if (server) return Promise.resolve(server.address().port);
  return new Promise((resolve, reject) => {
    const s = http.createServer(app);
    s.requestTimeout = 0;
    s.headersTimeout = 60_000;
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { server = s; resolve(s.address().port); });
  });
}

function startTunnel(port) {
  return new Promise((resolve, reject) => {
    // a config file or credentials in its home folder would change what it does: give it a new, empty, private one
    // each time (made before it starts, so nothing else can put a file there first)
    let home;
    try { home = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-')); } catch (e) { reject(e); return; }
    const p = spawn(BIN, ['tunnel', '--no-autoupdate', '--loglevel', 'info', '--url', `http://127.0.0.1:${port}`], {
      env: { PATH: process.env.PATH, HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    p.on('exit', () => fs.rm(home, { recursive: true, force: true }, () => {}));
    tunnel = p;
    let found = null; let buf = '';
    const timer = setTimeout(() => { if (!found) { p.kill('SIGKILL'); reject(new Error('the secure address took too long to start')); } }, START_TIMEOUT);
    const onData = (d) => {
      if (found) return;
      buf = (buf + d.toString()).slice(-8192);
      const m = buf.match(URL_RE);
      // the address is printed a moment before the tunnel is connected; wait for that too
      if (m && /Registered tunnel connection/.test(buf)) { found = m[0]; clearTimeout(timer); resolve(found); }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('error', (e) => { clearTimeout(timer); tunnel = null; reject(new Error(e.code === 'ENOENT' ? 'this server is missing the tunnel program (update the container)' : e.message)); });
    p.on('exit', (code) => {
      clearTimeout(timer);
      if (tunnel === p) { tunnel = null; url = null; }
      if (!found) reject(new Error(`the secure address couldn't start (${code ?? 'stopped'}). Check that your server can reach the internet.`));
      else if (wanted()) { console.log('[door] tunnel stopped; reopening'); setTimeout(sync, 5_000).unref(); }
    });
  });
}

/** a brand-new address can take a few seconds to resolve: check the door answers through it */
async function reachable(u) {
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${u}/_door`, { signal: AbortSignal.timeout(5_000), cache: 'no-store' });
      if (r.ok) return true;
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return false; // some networks can't reach their own public address; visitors still can
}

/** opens the door (if it isn't already) and returns its address */
export function open() {
  if (url && tunnel) return Promise.resolve(url);
  if (opening) return opening;
  if (Date.now() < retryAt) return Promise.reject(new Error('the last attempt failed a moment ago; try again in a minute'));
  opening = (async () => {
    try {
      const port = await listen();
      const u = await startTunnel(port);
      await reachable(u);
      url = u; failures = 0;
      console.log(`[door] open at ${u} (local port ${port})`);
      return u;
    } catch (e) {
      failures++;
      retryAt = Date.now() + Math.min(5 * 60_000, 10_000 * 2 ** (failures - 1));
      console.error('[door] could not open:', e.message);
      close();
      throw e;
    } finally { opening = null; }
  })();
  return opening;
}

/** shuts the door: the tunnel stops and the address is gone for good */
export function close() {
  const wasOpen = !!(url || tunnel || server);
  url = null;
  if (tunnel) { const t = tunnel; tunnel = null; t.kill('SIGTERM'); setTimeout(() => t.kill('SIGKILL'), 5_000).unref(); }
  if (server) { const s = server; server = null; s.close(); s.closeAllConnections?.(); }
  if (wasOpen) console.log('[door] closed');
}

/** open while a link for anyone is alive, shut otherwise */
export function sync() {
  let want = false;
  try { want = wanted(); } catch { /* database busy: try next time */ return; }
  if (want && !url && !opening && Date.now() >= retryAt && available()) open().catch(() => {});
  else if (!want && !opening && (url || tunnel || server)) close();
}

process.on('exit', () => { if (tunnel) tunnel.kill('SIGKILL'); });
