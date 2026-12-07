// Video compatibility: background remux/convert jobs + on-the-fly HLS with Intel VAAPI (QuickSync) acceleration.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { FFMPEG, DIRS, PORT, INTERNAL_TOKEN, VAAPI_DEVICE } from './config.js';
import { db, getSetting } from './db.js';
import { run, randomId, Queue, rmrf, moveFile, sleep } from './util.js';
import { originalPath, copyPath, encryptFile, withItem } from './storage.js';
import { startActivity } from './activity.js';

export const SEG = 4;

// ---------- hardware detection ----------
let hwStatus = null;
export async function detectHw(force = false) {
  if (hwStatus && !force) return hwStatus;
  const pref = getSetting('playback.hwaccel');
  hwStatus = { device: fs.existsSync(VAAPI_DEVICE), vaapi: false, tested: true, preference: pref };
  if (hwStatus.device) {
    try {
      await run(FFMPEG, ['-v', 'error', '-vaapi_device', VAAPI_DEVICE, '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30', '-t', '1',
        '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-f', 'null', '-'], { timeout: 20_000 });
      hwStatus.vaapi = true;
    } catch (e) { hwStatus.error = e.message.slice(0, 300); }
  }
  return hwStatus;
}
function modesFor() {
  const pref = getSetting('playback.hwaccel');
  if (pref === 'off' || !hwStatus?.vaapi) return ['cpu'];
  return ['vaapi', 'vaapi-sw', 'cpu'];
}

export function inputFor(m) {
  return m.encrypted ? `http://127.0.0.1:${PORT}/internal/raw/${m.id}?k=${INTERNAL_TOKEN}` : originalPath(m);
}
/** -protocol_whitelist for reading m: only what its input needs, so a file that is really a playlist can't make ffmpeg fetch addresses */
const inputProtocols = (m) => ['-protocol_whitelist', m.encrypted ? 'http,tcp' : 'file,pipe'];

function targetSize(m) {
  const maxH = Number(getSetting('playback.maxHeight')) || 0;
  let w = m.width || 0; let h = m.height || 0;
  if (!w || !h) return null;
  const short = Math.min(w, h);
  if (maxH && short > maxH) {
    const s = maxH / short; w = Math.round((w * s) / 2) * 2; h = Math.round((h * s) / 2) * 2;
    return { w, h };
  }
  return { w: Math.round(w / 2) * 2, h: Math.round(h / 2) * 2, same: true };
}

function videoArgs(mode, m, live) {
  const t = targetSize(m);
  const pre = []; let vf; let enc;
  if (mode === 'vaapi') {
    pre.push('-hwaccel', 'vaapi', '-hwaccel_device', VAAPI_DEVICE, '-hwaccel_output_format', 'vaapi');
    vf = t && !t.same ? `scale_vaapi=w=${t.w}:h=${t.h}:format=nv12` : 'scale_vaapi=format=nv12';
    enc = ['-c:v', 'h264_vaapi', '-qp', live ? '24' : '21', '-profile:v', 'high'];
  } else if (mode === 'vaapi-sw') {
    pre.push('-vaapi_device', VAAPI_DEVICE);
    vf = `${t && !t.same ? `scale=${t.w}:${t.h},` : ''}format=nv12,hwupload`;
    enc = ['-c:v', 'h264_vaapi', '-qp', live ? '24' : '21', '-profile:v', 'high'];
  } else {
    vf = `${t && !t.same ? `scale=${t.w}:${t.h},` : 'scale=trunc(iw/2)*2:trunc(ih/2)*2,'}format=yuv420p`;
    enc = ['-c:v', 'libx264', '-preset', live ? 'veryfast' : 'fast', '-crf', live ? '23' : '20', '-profile:v', 'high'];
  }
  const audio = m.acodec ? ['-c:a', 'aac', '-b:a', '192k', '-ac', '2'] : ['-an'];
  return { pre, vf, enc, audio };
}

// ---------- background remux / convert ----------
const convertQueue = new Queue(1);
const queued = new Set();

export function queueConvert(mediaId) {
  if (queued.has(mediaId)) return;
  queued.add(mediaId);
  convertQueue.push(() => convert(mediaId).finally(() => queued.delete(mediaId))).catch((e) => console.error('[convert]', e.message));
}
export const convertPending = (id) => queued.has(id);

async function convert(mediaId) {
  const m = db.prepare('SELECT * FROM media WHERE id = ?').get(mediaId);
  if (!m || m.has_copy || m.deleted_at) return;
  await detectHw();
  const act = startActivity(m.vault, 'convert', `${m.playable === 2 ? 'Optimizing' : 'Converting'} ${m.filename}`);
  const tmp = path.join(DIRS.work, `${m.uid}-conv.mp4`);
  const input = inputFor(m);
  try {
    if (m.playable === 2) {
      await ffmpegProgress(['-v', 'error', '-y', ...inputProtocols(m), '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
        ...(m.vcodec === 'hevc' ? ['-tag:v', 'hvc1'] : []), '-movflags', '+faststart', '-sn', '-dn', tmp], m.duration, (p) => act.update({ progress: p }));
    } else {
      let ok = false; let lastErr;
      for (const mode of modesFor()) {
        const a = videoArgs(mode, m, false);
        try {
          await ffmpegProgress(['-v', 'error', '-y', ...a.pre, ...inputProtocols(m), '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-vf', a.vf, ...a.enc, ...a.audio,
            '-movflags', '+faststart', '-sn', '-dn', '-max_muxing_queue_size', '4096', tmp], m.duration, (p) => act.update({ progress: p, detail: mode }));
          ok = true; break;
        } catch (e) { lastErr = e; }
      }
      if (!ok) throw lastErr;
    }
    // written inside the item's lock, where the item is NOW (it may have been moved, encrypted, resealed or deleted
    // while converting)
    await withItem(m.id, async () => {
      const cur = db.prepare('SELECT * FROM media WHERE id = ?').get(m.id);
      if (!cur || cur.deleted_at || cur.encrypted === 2) { await fs.promises.unlink(tmp).catch(() => {}); return; }
      const dst = copyPath(cur, 'mp4');
      if (cur.encrypted) { await encryptFile(tmp, dst); await fs.promises.unlink(tmp); }
      else await moveFile(tmp, dst);
      db.prepare('UPDATE media SET has_copy = 1 WHERE id = ?').run(cur.id);
    });
    act.done();
  } catch (e) {
    act.fail(e);
    await fs.promises.unlink(tmp).catch(() => {});
    throw e;
  }
}

function ffmpegProgress(args, duration, onProgress) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-progress', 'pipe:1', '-nostats', ...args]);
    let err = '';
    p.stdout.on('data', (d) => {
      const mt = /out_time_us=(\d+)/.exec(d.toString());
      if (mt && duration) onProgress(Math.min(0.99, Number(mt[1]) / 1e6 / duration));
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`ffmpeg failed: ${err.slice(-500)}`))));
    p.on('error', reject);
  });
}

// ---------- live HLS ----------
const jobs = new Map(); // key -> job
const workingMode = new Map(); // mediaId -> mode index

export const MAX_DURATION = 48 * 3600;
export function hlsPlaylist(m) {
  // a file can claim any length: past two days it's treated as two days (a huge claim used to build a playlist so long
  // the server ran out of memory)
  const dur = Math.min(MAX_DURATION, Math.max(0.1, Number.isFinite(m.duration) ? m.duration : 0));
  const n = Math.ceil(dur / SEG);
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${SEG + 1}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (let i = 0; i < n; i++) {
    const d = i === n - 1 ? dur - SEG * (n - 1) : SEG;
    lines.push(`#EXTINF:${d.toFixed(3)},`, `seg/${i}.ts`);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

function killJob(key) {
  const j = jobs.get(key);
  if (!j) return;
  jobs.delete(key);
  clearTimeout(j.idle);
  try { j.proc.kill('SIGKILL'); } catch { /* gone */ }
  rmrf(j.dir);
}

function startJob(key, m, startSeg) {
  killJob(key);
  // global cap of 3 concurrent live transcodes
  if (jobs.size >= 3) killJob([...jobs.values()].sort((a, b) => a.lastUse - b.lastUse)[0].key);
  const modes = modesFor();
  const modeIdx = Math.min(workingMode.get(m.id) || 0, modes.length - 1);
  const mode = modes[modeIdx];
  const dir = path.join(DIRS.hls, `${m.id}-${randomId(6)}`);
  fs.mkdirSync(dir, { recursive: true });
  const a = videoArgs(mode, m, true);
  const start = startSeg * SEG;
  const args = ['-v', 'error', '-y', ...a.pre, '-ss', String(start), ...inputProtocols(m), '-i', inputFor(m),
    '-map', '0:v:0', '-map', '0:a:0?', '-vf', a.vf, ...a.enc, '-force_key_frames', `expr:gte(t,n_forced*${SEG})`,
    ...(mode === 'cpu' ? ['-sc_threshold', '0'] : []), ...a.audio, '-sn', '-dn', '-max_muxing_queue_size', '4096',
    '-f', 'hls', '-hls_time', String(SEG), '-hls_segment_type', 'mpegts', '-hls_flags', 'temp_file+independent_segments',
    '-hls_list_size', '0', '-start_number', String(startSeg), '-output_ts_offset', String(start),
    '-hls_segment_filename', path.join(dir, '%d.ts'), path.join(dir, 'ff.m3u8')];
  const proc = spawn(FFMPEG, args);
  const job = { key, m, dir, proc, startSeg, ended: false, failed: false, err: '', lastUse: Date.now(), modeIdx, started: Date.now() };
  proc.stderr.on('data', (d) => { job.err = (job.err + d).slice(-2000); });
  // ffmpeg missing or not runnable: fail the job (an unhandled 'error' would take the server down)
  proc.on('error', (e) => {
    job.ended = true; job.failed = true; job.err = e.message;
    console.error(`[hls] could not start ffmpeg for media ${m.id}: ${e.message}`);
  });
  proc.on('close', (code) => {
    job.ended = true;
    if (code !== 0 && code !== null) {
      const produced = fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith('.ts'));
      if (!produced) {
        job.failed = true;
        if (modeIdx < modes.length - 1) workingMode.set(m.id, modeIdx + 1);
        console.error(`[hls] ${mode} failed for media ${m.id}: ${job.err.slice(-400)}`);
      }
    }
  });
  jobs.set(key, job);
  bumpIdle(job);
  return job;
}

function bumpIdle(job) {
  job.lastUse = Date.now();
  clearTimeout(job.idle);
  job.idle = setTimeout(() => killJob(job.key), 60_000);
}

function lastSegment(job) {
  let max = job.startSeg - 1;
  try { for (const f of fs.readdirSync(job.dir)) { const n = parseInt(f, 10); if (f.endsWith('.ts') && n > max) max = n; } } catch { /* ignore */ }
  return max;
}

/** Resolve a segment file path, starting/restarting ffmpeg as needed. */
export async function getSegment(m, sid, n) {
  const key = `${m.id}:${sid}`;
  let job = jobs.get(key);
  const file = () => path.join(job.dir, `${n}.ts`);
  if (job && fs.existsSync(file())) { bumpIdle(job); return file(); }
  if (!job || n < job.startSeg || n > lastSegment(job) + 6 || (job.ended && !fs.existsSync(file()))) {
    job = startJob(key, m, n);
  }
  bumpIdle(job);
  for (let tries = 0; ; tries++) {
    if (fs.existsSync(file())) return file();
    if (job.failed) {
      if (job.modeIdx < modesFor().length - 1 && tries < 400) { job = startJob(key, m, n); continue; }
      throw new Error('Transcoding failed');
    }
    if (job.ended && !fs.existsSync(file())) throw new Error('Segment unavailable');
    if (tries > 600) throw new Error('Transcode timeout');
    await sleep(100);
    if (jobs.get(key) !== job) job = jobs.get(key) || job; // superseded
  }
}

export function stopHls(mediaId, sid) { killJob(`${mediaId}:${sid}`); }

export async function cleanupHlsDir() { await rmrf(DIRS.hls); fs.mkdirSync(DIRS.hls, { recursive: true }); }
