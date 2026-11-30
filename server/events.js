// Server-sent events: tell every open app (all panes, all devices) when the library changes.
const clients = new Map(); // vault -> Set(res)

export function eventsHandler(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  const set = clients.get(req.vault) || new Set();
  clients.set(req.vault, set);
  set.add(res);
  // every 15 s, so an app waiting on the stream notices a dead connection quickly (and proxies keep it open)
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => { clearInterval(ping); set.delete(res); });
}

const pending = new Map();
/** Debounced broadcast so a 200-file import sends a handful of events, not 200. */
export function emit(vault, type, data = {}) {
  const key = `${vault}:${type}`;
  if (pending.has(key)) return;
  pending.set(key, setTimeout(() => {
    pending.delete(key);
    for (const res of clients.get(vault) || []) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  }, 700));
}
