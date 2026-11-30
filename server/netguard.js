// Keeps server-side fetches of web addresses (browser saves, shared links, the media proxy, native browsing)
// away from this machine and your home network — a web page must not be able to make Stash fetch
// http://127.0.0.1:8686/... or your router's admin page.
import dns from 'node:dns';
import net from 'node:net';

const V4_PRIVATE = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12],
  [0xc0000000, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xe0000000, 4], [0xf0000000, 4],
];
function v4Private(ip) {
  const n = ip.split('.').reduce((a, b) => (a << 8) + (Number(b) & 255), 0) >>> 0;
  return V4_PRIVATE.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)));
}
/** IPv6 text → 8 numbers (handles "::" and a trailing dotted IPv4), or null if it doesn't parse */
function v6Words(ip) {
  let s = ip;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    if (!net.isIPv4(dotted[1])) return null;
    const b = dotted[1].split('.').map(Number);
    s = `${s.slice(0, -dotted[1].length)}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = (h) => (h ? h.split(':') : []);
  const head = part(halves[0]); const tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const words = [...head, ...Array(fill).fill('0'), ...tail];
  if (words.length !== 8 || words.some((w) => !/^[0-9a-f]{1,4}$/.test(w))) return null;
  return words.map((w) => parseInt(w, 16));
}
const v4FromWords = (a, b) => `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
/** true for loopback / private / link-local / reserved addresses — and for anything that doesn't parse (fail closed) */
export function isPrivateIp(ip) {
  ip = String(ip || '').replace(/^\[|\]$/g, '').toLowerCase().replace(/%.*$/, ''); // drop a zone id (fe80::1%eth0)
  if (net.isIPv4(ip)) return v4Private(ip);
  if (!net.isIPv6(ip)) return true;
  const w = v6Words(ip);
  if (!w) return true;
  const zero5 = w.slice(0, 5).every((x) => x === 0);
  // IPv4-mapped (::ffff:a.b.c.d, also written ::ffff:7f00:1): judge the IPv4 address inside
  if (zero5 && w[5] === 0xffff) return v4Private(v4FromWords(w[6], w[7]));
  if (zero5 && w[5] === 0) return true; // ::/96 — ::, ::1 and the old IPv4-compatible form
  if (w.slice(0, 4).every((x) => x === 0) && w[4] === 0xffff && w[5] === 0) return true; // ::ffff:0:0:0/96 (IPv4-translated)
  if (w[0] === 0x64 && w[1] === 0xff9b) return true; // NAT64 (64:ff9b::/96 and 64:ff9b:1::/48)
  if (w[0] === 0x100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true; // 100::/64 discard
  if (w[0] === 0x2002) return true; // 6to4 — tunnels to an embedded IPv4 address
  if (w[0] === 0x2001 && w[1] === 0) return true; // Teredo
  if (w[0] === 0x2001 && w[1] === 0xdb8) return true; // documentation
  if ((w[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0) return true; // link-local, old site-local
  if ((w[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}
/** names that obviously mean "this machine / local network" (checked without DNS) */
export function isLocalName(host) {
  host = String(host || '').toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.internal')
    || host.endsWith('.home.arpa') || !host.includes('.') && !net.isIP(host) || (!!net.isIP(host.replace(/%.*$/, '')) && isPrivateIp(host));
}
/** quick check without DNS (for synchronous pipelines) */
export function urlLooksLocal(u) {
  try { const x = new URL(u); return !/^https?:$/.test(x.protocol) || isLocalName(x.hostname); } catch { return true; }
}
/** full check: also resolves the name and refuses if any address is private (or the name doesn't resolve) */
export async function assertPublicUrl(u) {
  let x;
  try { x = new URL(u); } catch { throw Object.assign(new Error('Bad URL'), { status: 400 }); }
  if (!/^https?:$/.test(x.protocol) || isLocalName(x.hostname)) throw Object.assign(new Error('That address is on your local network'), { status: 400 });
  if (!net.isIP(x.hostname.replace(/^\[|\]$/g, ''))) {
    let addrs;
    try { addrs = await dns.promises.lookup(x.hostname, { all: true }); } catch { throw Object.assign(new Error(`Can't find ${x.hostname}`), { status: 400 }); }
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw Object.assign(new Error('That address is on your local network'), { status: 400 });
  }
  return x;
}

/**
 * dns.lookup replacement for http(s).get: the address actually connected to is checked, so a name can't
 * resolve to a public address for assertPublicUrl and then to 127.0.0.1 for the connection (DNS rebinding).
 */
export function publicLookup(hostname, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  dns.lookup(hostname, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs?.length) return cb(Object.assign(new Error(`Can't find ${hostname}`), { code: 'ENOTFOUND' }));
    const bad = addrs.find((a) => isPrivateIp(a.address));
    if (bad) return cb(Object.assign(new Error('That address is on your local network'), { code: 'ELOCALADDR' }));
    if (opts.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}
