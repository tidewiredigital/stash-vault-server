// HTTPS for the iOS app on the same port as the web UI.
// A self-signed certificate is made on first start (kept in /config/tls). The app pins its fingerprint when it links,
// so no certificate authority is involved. Plain HTTP keeps working on the same port for the web UI.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { CONFIG_DIR } from './config.js';

const DIR = path.join(CONFIG_DIR, 'tls');
const KEY = path.join(DIR, 'key.pem');
const CERT = path.join(DIR, 'cert.pem');

export function ensureCert() {
  if (!fs.existsSync(KEY) || !fs.existsSync(CERT)) {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes',
      '-keyout', KEY, '-out', CERT, '-days', '7300', '-subj', '/CN=Stash Server'], { stdio: 'ignore' });
    fs.chmodSync(KEY, 0o600);
  }
  // keep the private key private, whatever permissions it was created with
  try { fs.chmodSync(DIR, 0o700); fs.chmodSync(KEY, 0o600); } catch { /* read-only config */ }
  const cert = fs.readFileSync(CERT);
  const x = new crypto.X509Certificate(cert);
  return { key: fs.readFileSync(KEY), cert, fingerprint: crypto.createHash('sha256').update(x.raw).digest('hex') };
}

let fingerprint = null;
export const certFingerprint = () => fingerprint;

/**
 * One TCP port, two protocols: a TLS ClientHello starts with 0x16, anything else is plain HTTP.
 * Returns the net.Server to listen on; `onUpgrade` is attached to both HTTP and HTTPS.
 */
export function dualServer(httpServer, app, onUpgrade) {
  let httpsServer = null;
  try {
    const c = ensureCert();
    fingerprint = c.fingerprint;
    httpsServer = https.createServer({ key: c.key, cert: c.cert, minVersion: 'TLSv1.2' }, app);
    httpsServer.requestTimeout = httpServer.requestTimeout;
    httpsServer.headersTimeout = httpServer.headersTimeout;
    httpsServer.keepAliveTimeout = httpServer.keepAliveTimeout;
    httpsServer.on('upgrade', onUpgrade);
  } catch (e) {
    console.error(`  https:  couldn't create a certificate (${e.message}) — HTTP only`);
  }
  httpServer.on('upgrade', onUpgrade);
  const server = net.createServer({ pauseOnConnect: true }, (socket) => {
    socket.on('error', () => socket.destroy());
    // a connection that never says anything is dropped (otherwise idle sockets could pile up)
    const idle = setTimeout(() => socket.destroy(), 15_000);
    socket.once('close', () => clearTimeout(idle));
    socket.once('readable', () => {
      clearTimeout(idle);
      const first = socket.read(1);
      if (!first) return socket.destroy();
      socket.unshift(first);
      (httpsServer && first[0] === 0x16 ? httpsServer : httpServer).emit('connection', socket);
    });
    socket.resume(); socket.pause();
  });
  server.closeAll = () => { server.close(); httpServer.close(); httpsServer?.close(); };
  return server;
}
