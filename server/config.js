import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// everything Stash creates (database, keys, media, temp files) is readable by its own user only
process.umask(0o077);

const env = process.env;
export const PORT = parseInt(env.PORT || '8686', 10);
export const CONFIG_DIR = path.resolve(env.STASH_CONFIG || '/config');
export const MEDIA_DIR = path.resolve(env.STASH_MEDIA || path.join(CONFIG_DIR, 'media'));
export const DOWNLOADS_DIR = path.resolve(env.STASH_DOWNLOADS || '/downloads');
export const IMPORT_DIR = path.resolve(env.STASH_IMPORT || '/import');
/** optional: a folder on the array for the library itself (originals and playable copies), instead of App Data */
export const LIBRARY_DIR = path.resolve(env.STASH_LIBRARY || '/library');
export const LIBRARY_EXPLICIT = !!env.STASH_LIBRARY;
export const CACHE_DIR = path.join(CONFIG_DIR, 'cache');
export const TMP_DIR = path.join(CONFIG_DIR, 'tmp');
export const FFMPEG = env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE = env.FFPROBE_PATH || 'ffprobe';
export const VAAPI_DEVICE = env.VAAPI_DEVICE || '/dev/dri/renderD128';
export const INTERNAL_TOKEN = (await import('node:crypto')).randomBytes(24).toString('hex');

export const DIRS = {
  originals: path.join(MEDIA_DIR, 'originals'),
  thumbs: path.join(MEDIA_DIR, 'thumbs'),
  playable: path.join(MEDIA_DIR, 'playable'),
  hls: path.join(CACHE_DIR, 'hls'),
  uploads: path.join(TMP_DIR, 'uploads'),
  work: path.join(TMP_DIR, 'work'),
  branding: path.join(CONFIG_DIR, 'branding'),
};

for (const d of [CONFIG_DIR, MEDIA_DIR, CACHE_DIR, TMP_DIR, ...Object.values(DIRS)]) {
  fs.mkdirSync(d, { recursive: true });
}
