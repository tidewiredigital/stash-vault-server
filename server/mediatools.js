// Probing, thumbnails, perceptual hashes, metadata
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { FFMPEG, FFPROBE, DIRS } from './config.js';
import { getSetting } from './db.js';
import { run, randomId, RAW_EXT } from './util.js';

sharp.cache(false);
sharp.concurrency(2);

const SHARP_IN = new Set(['jpg', 'jpeg', 'jfif', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'svg']);
const SAFARI_IMG = new Set(['jpg', 'jpeg', 'jfif', 'png', 'gif', 'webp', 'avif', 'heic', 'heif', 'svg', 'bmp', 'ico', 'tif', 'tiff', 'jxl']);
// Formats that need a JPEG "display copy" so every browser can show them
const NEEDS_DISPLAY = new Set(['heic', 'heif', 'psd', 'jxl', 'tif', 'tiff', 'bmp', ...RAW_EXT]);

export async function ffprobe(file) {
  const { stdout } = await run(FFPROBE, ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 60_000 });
  const j = JSON.parse(stdout.toString());
  // a playlist is a list of addresses, not a video: never let one into the library (ffmpeg would follow it later)
  if (/(^|,)(hls|applehttp|dash|concat)(,|$)/.test(j.format?.format_name || '')) throw new Error('Playlists are not supported');
  return j;
}

export async function exifRead(file) {
  try {
    const { stdout } = await run('exiftool', ['-json', '-n', '-m', '-q', '-q', '-fast2', file], { timeout: 60_000 });
    const obj = JSON.parse(stdout.toString())[0] || {};
    const out = {};
    let n = 0;
    for (const [k, v] of Object.entries(obj)) {
      if (['SourceFile', 'Directory', 'FilePermissions', 'ThumbnailImage', 'PreviewImage', 'JpgFromRaw'].includes(k)) continue;
      if (typeof v === 'string' && (v.startsWith('(Binary') || v.length > 500)) continue;
      out[k] = v;
      if (++n > 250) break;
    }
    return out;
  } catch { return {}; }
}

export async function stripGps(file) {
  try {
    await run('exiftool', ['-overwrite_original', '-m', '-q', '-q', '-gps:all=', '-xmp:GPS*=', '-GPSCoordinates=', '-LocationInformation=', '-Keys:GPSCoordinates=', file], { timeout: 120_000 });
    return true;
  } catch { return false; }
}

function parseExifDate(v) {
  if (!v || typeof v !== 'string') return null;
  const m = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(v);
  if (!m || m[1] === '0000') return null;
  const tz = /([+-]\d{2}:\d{2}|Z)$/.exec(v);
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${tz ? tz[1] : ''}`;
  const t = Date.parse(iso);
  return Number.isFinite(t) && t > 0 ? t : null;
}

export function takenFromMeta(meta, probe) {
  for (const k of ['DateTimeOriginal', 'SubSecDateTimeOriginal', 'CreationDate', 'CreateDate', 'MediaCreateDate', 'TrackCreateDate', 'ModifyDate']) {
    const t = parseExifDate(meta[k]);
    if (t && t > Date.UTC(1990, 0, 1)) return t;
  }
  const ct = probe?.format?.tags?.creation_time;
  if (ct) { const t = Date.parse(ct); if (t > Date.UTC(1990, 0, 1)) return t; }
  return null;
}

/** Determine playback compatibility for iOS Safari: 1 direct, 2 remux needed, 0 transcode needed */
export function videoPlayability(probe, ext) {
  const v = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = probe.streams.find((s) => s.codec_type === 'audio');
  if (!v) return 0;
  const vOk = v.codec_name === 'h264' ? !/10le|10be|422|444/.test(String(v.pix_fmt))
    : v.codec_name === 'hevc' ? true
    : v.codec_name === 'av1' ? !!getSetting('playback.av1Direct')
    : false;
  const aOk = !a || ['aac', 'mp3', 'alac', 'ac3', 'eac3', 'flac'].includes(a.codec_name);
  if (!vOk || !aOk) return 0;
  const fmt = String(probe.format.format_name || '');
  const isMp4 = /mov|mp4/.test(fmt) && ['mp4', 'm4v', 'mov', '3gp'].includes(ext);
  if (v.codec_name === 'hevc' && v.codec_tag_string !== 'hvc1') return 2;
  return isMp4 ? 1 : 2;
}

export function videoInfo(probe) {
  const v = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = probe.streams.find((s) => s.codec_type === 'audio');
  let width = v?.width || 0; let height = v?.height || 0;
  const rot = Math.abs(Number(v?.tags?.rotate || v?.side_data_list?.find((d) => d.rotation !== undefined)?.rotation || 0));
  if (rot === 90 || rot === 270) [width, height] = [height, width];
  let fps = 0;
  if (v?.avg_frame_rate) { const [n, d] = v.avg_frame_rate.split('/').map(Number); if (d) fps = n / d; }
  return {
    width, height, fps: Math.round(fps * 100) / 100,
    duration: saneDuration(probe.format.duration || v?.duration),
    vcodec: v?.codec_name || null, acodec: a?.codec_name || null,
    container: String(probe.format.format_name || '').split(',')[0],
    bitrate: Number(probe.format.bit_rate || 0),
  };
}

async function decodeToJpeg(file, ext) {
  const tmp = path.join(DIRS.work, `${randomId(8)}.jpg`);
  try {
    if (ext === 'heic' || ext === 'heif') {
      await run('heif-convert', ['-q', '92', file, tmp], { timeout: 120_000 });
    } else if (RAW_EXT.has(ext)) {
      for (const tag of ['-JpgFromRaw', '-PreviewImage', '-ThumbnailImage']) {
        try {
          const { stdout } = await run('exiftool', ['-b', tag, file], { timeout: 60_000 });
          if (stdout.length > 1000) { await fs.promises.writeFile(tmp, stdout); break; }
        } catch { /* try next */ }
      }
      if (!fs.existsSync(tmp)) throw new Error('no embedded preview');
    } else {
      await run(FFMPEG, ['-v', 'error', '-y', '-protocol_whitelist', 'file,pipe', '-i', file, '-frames:v', '1', '-q:v', '2', tmp], { timeout: 120_000 });
    }
    // heif-convert may create name-1.jpg for multi-image files
    if (!fs.existsSync(tmp)) {
      const alt = tmp.replace(/\.jpg$/, '-1.jpg');
      if (fs.existsSync(alt)) await fs.promises.rename(alt, tmp);
    }
    return await fs.promises.readFile(tmp);
  } finally { fs.promises.unlink(tmp).catch(() => {}); }
}

/** Returns { img: sharp-compatible input (path or buffer), width, height } for any still image */
export async function imageSource(file, ext) {
  let input = file;
  if (!SHARP_IN.has(ext)) input = await decodeToJpeg(file, ext);
  let meta;
  try { meta = await sharp(input, { animated: false, limitInputPixels: 268_402_689 }).metadata(); }
  catch {
    input = await decodeToJpeg(file, ext);
    meta = await sharp(input, { limitInputPixels: 268_402_689 }).metadata();
  }
  let { width, height } = meta;
  if (meta.orientation >= 5) [width, height] = [height, width];
  return { input, width, height };
}

export async function makeThumb(input) {
  return sharp(input, { animated: false, limitInputPixels: 268_402_689 })
    .rotate()
    .resize({ width: 480, height: 480, fit: 'outside', withoutEnlargement: true })
    .flatten({ background: '#000' })
    .jpeg({ quality: 78, mozjpeg: true })
    .toBuffer();
}

export async function videoFrame(file, duration, height = 720) {
  const t = duration > 2 ? Math.min(duration * 0.1, 30) : 0;
  const args = ['-v', 'error', '-ss', String(t), '-protocol_whitelist', 'file,pipe', '-i', file, '-frames:v', '1', '-vf', `scale=-2:'min(${height},ih)'`, '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '3', '-'];
  const { stdout } = await run(FFMPEG, args, { timeout: 120_000 });
  if (!stdout.length) throw new Error('no frame');
  return stdout;
}

export async function dhash(buf) {
  const { data } = await sharp(buf).grayscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  let bits = '';
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) bits += data[r * 9 + c] > data[r * 9 + c + 1] ? '1' : '0';
  return BigInt('0b' + bits).toString(16).padStart(16, '0');
}

export function needsDisplayCopy(ext) { return NEEDS_DISPLAY.has(ext); }
export function safariCanShow(ext) { return SAFARI_IMG.has(ext); }

export async function displayJpeg(input) {
  return sharp(input, { limitInputPixels: 268_402_689 }).rotate().resize({ width: 4096, height: 4096, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90 }).toBuffer();
}

export const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml', jxl: 'image/jxl', ico: 'image/x-icon',
  psd: 'image/vnd.adobe.photoshop', dng: 'image/x-adobe-dng',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm', avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv', flv: 'video/x-flv', mpg: 'video/mpeg', mpeg: 'video/mpeg', ts: 'video/mp2t', m2ts: 'video/mp2t', mts: 'video/mp2t',
  '3gp': 'video/3gpp', ogv: 'video/ogg',
};
export const mimeFor = (ext) => MIME[ext] || 'application/octet-stream';

/** a length in seconds a file or a device claims: unknown (0) when it isn't a sane number, at most two days */
export function saneDuration(x) {
  const d = Number(x);
  return Number.isFinite(d) && d > 0 ? Math.min(d, 48 * 3600) : 0;
}
