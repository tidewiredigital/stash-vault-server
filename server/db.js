import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { CONFIG_DIR } from './config.js';

export const db = new Database(path.join(CONFIG_DIR, 'stash.db'));
db.pragma('journal_mode = WAL');
// files made by an older version (or Unraid's defaults) may be readable by others: tighten them on every start
for (const f of ['stash.db', 'stash.db-wal', 'stash.db-shm']) { try { fs.chmodSync(path.join(CONFIG_DIR, f), 0o600); } catch { /* not there */ } }
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

const MIGRATIONS = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, created INTEGER, last_seen INTEGER, expires INTEGER,
    unlocked INTEGER DEFAULT 1, vault TEXT DEFAULT 'main', ip TEXT, ua TEXT,
    failed_pins INTEGER DEFAULT 0, pin_block_until INTEGER DEFAULT 0, challenge TEXT
  );
  CREATE TABLE credentials (
    id TEXT PRIMARY KEY, public_key BLOB, counter INTEGER, transports TEXT, name TEXT, created INTEGER
  );
  CREATE TABLE breakins (id INTEGER PRIMARY KEY, ts INTEGER, ip TEXT, ua TEXT, kind TEXT, detail TEXT);
  CREATE TABLE media (
    id INTEGER PRIMARY KEY, vault TEXT NOT NULL DEFAULT 'main', uid TEXT UNIQUE NOT NULL,
    filename TEXT, ext TEXT, kind TEXT, mime TEXT, size INTEGER, width INTEGER, height INTEGER,
    duration REAL, vcodec TEXT, acodec TEXT, container TEXT, fps REAL, bitrate INTEGER,
    playable INTEGER DEFAULT 1, has_copy INTEGER DEFAULT 0, display_ext TEXT,
    sha256 TEXT, phash TEXT, taken_at INTEGER, added_at INTEGER, favorite INTEGER DEFAULT 0,
    deleted_at INTEGER, encrypted INTEGER DEFAULT 0, thumb_v INTEGER DEFAULT 1,
    source TEXT, source_url TEXT, source_name TEXT, caption TEXT,
    live_video_id INTEGER, live_hidden INTEGER DEFAULT 0, content_id TEXT, meta TEXT
  );
  CREATE INDEX media_vault_added ON media(vault, deleted_at, added_at);
  CREATE INDEX media_vault_taken ON media(vault, deleted_at, taken_at);
  CREATE INDEX media_sha ON media(vault, sha256);
  CREATE TABLE albums (
    id INTEGER PRIMARY KEY, vault TEXT NOT NULL DEFAULT 'main', parent_id INTEGER REFERENCES albums(id) ON DELETE SET NULL,
    name TEXT NOT NULL, is_folder INTEGER DEFAULT 0, cover_media_id INTEGER, pinned INTEGER DEFAULT 0,
    sort INTEGER DEFAULT 0, created_at INTEGER
  );
  CREATE TABLE album_media (
    album_id INTEGER REFERENCES albums(id) ON DELETE CASCADE, media_id INTEGER REFERENCES media(id) ON DELETE CASCADE,
    added_at INTEGER, PRIMARY KEY (album_id, media_id)
  );
  CREATE TABLE tags (id INTEGER PRIMARY KEY, vault TEXT NOT NULL DEFAULT 'main', name TEXT NOT NULL, UNIQUE(vault, name));
  CREATE TABLE media_tags (
    media_id INTEGER REFERENCES media(id) ON DELETE CASCADE, tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (media_id, tag_id)
  );
  CREATE TABLE performers (
    id INTEGER PRIMARY KEY, vault TEXT NOT NULL DEFAULT 'main', name TEXT NOT NULL, cover_media_id INTEGER,
    pinned INTEGER DEFAULT 0, created_at INTEGER, UNIQUE(vault, name)
  );
  CREATE TABLE media_performers (
    media_id INTEGER REFERENCES media(id) ON DELETE CASCADE, performer_id INTEGER REFERENCES performers(id) ON DELETE CASCADE,
    PRIMARY KEY (media_id, performer_id)
  );
  CREATE TABLE browser_tabs (
    id TEXT PRIMARY KEY, vault TEXT, url TEXT, title TEXT, position INTEGER, created INTEGER, updated INTEGER, adblock INTEGER DEFAULT 1, desktop INTEGER DEFAULT 0
  );
  CREATE TABLE browser_bookmarks (id INTEGER PRIMARY KEY, vault TEXT, url TEXT, title TEXT, created INTEGER);
  CREATE TABLE browser_history (id INTEGER PRIMARY KEY, vault TEXT, url TEXT, title TEXT, ts INTEGER);
  CREATE TABLE browser_downloads (
    id TEXT PRIMARY KEY, vault TEXT, url TEXT, filename TEXT, path TEXT, size INTEGER, received INTEGER,
    state TEXT, created INTEGER, saved_media_id INTEGER
  );
  `,
  `ALTER TABLE browser_tabs ADD COLUMN mode TEXT DEFAULT 'native';`,
  `UPDATE browser_tabs SET mode = 'server'; DELETE FROM settings WHERE key = 'browser.mode';`,
  // 2.6: the server is no longer a browser — its tabs, history, downloads, proxy and VPN settings go
  `DROP TABLE IF EXISTS browser_tabs; DROP TABLE IF EXISTS browser_bookmarks; DROP TABLE IF EXISTS browser_history; DROP TABLE IF EXISTS browser_downloads;
   DELETE FROM settings WHERE key LIKE 'browser.%' OR key LIKE 'safari.%' OR key LIKE 'vpn.%' OR key LIKE 'share.%';`,
  // 2.7: Send to Server (media extraction jobs). Cookies are never stored here — they live in memory only.
  `CREATE TABLE extract_jobs (
    id TEXT PRIMARY KEY, vault TEXT NOT NULL DEFAULT 'main', url TEXT NOT NULL, title TEXT, grab TEXT DEFAULT 'all',
    album_id INTEGER, new_album TEXT, media TEXT, user_agent TEXT, status TEXT NOT NULL DEFAULT 'queued',
    found_images INTEGER DEFAULT 0, found_videos INTEGER DEFAULT 0, imported INTEGER DEFAULT 0, skipped INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0, errors TEXT, media_ids TEXT, created_at INTEGER, updated_at INTEGER
  );
  CREATE INDEX extract_jobs_vault ON extract_jobs(vault, created_at);`,
  // 2.10: where each item's files live: App Data (/config/media) or the Library folder (/library)
  `ALTER TABLE media ADD COLUMN location TEXT DEFAULT 'appdata';`,
  // 2.11: live sync (what changed since a moment, and what was removed) and private share links
  `ALTER TABLE media ADD COLUMN updated_at INTEGER DEFAULT 0;
   CREATE INDEX media_vault_updated ON media(vault, updated_at);
   CREATE TABLE media_removed (media_id INTEGER NOT NULL, vault TEXT NOT NULL, ts INTEGER NOT NULL);
   CREATE INDEX media_removed_ts ON media_removed(vault, ts);
   CREATE TRIGGER media_touch AFTER UPDATE OF favorite, caption, filename, deleted_at ON media
     WHEN OLD.favorite IS NOT NEW.favorite OR OLD.caption IS NOT NEW.caption OR OLD.filename IS NOT NEW.filename OR OLD.deleted_at IS NOT NEW.deleted_at
     BEGIN UPDATE media SET updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) WHERE id = NEW.id; END;
   CREATE TRIGGER media_gone AFTER DELETE ON media
     BEGIN INSERT INTO media_removed (media_id, vault, ts) VALUES (OLD.id, OLD.vault, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)); END;
   CREATE TRIGGER album_media_in AFTER INSERT ON album_media
     BEGIN UPDATE media SET updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) WHERE id = NEW.media_id; END;
   CREATE TRIGGER album_media_out AFTER DELETE ON album_media
     BEGIN UPDATE media SET updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) WHERE id = OLD.media_id; END;
   CREATE TRIGGER media_tags_in AFTER INSERT ON media_tags
     BEGIN UPDATE media SET updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) WHERE id = NEW.media_id; END;
   CREATE TRIGGER media_tags_out AFTER DELETE ON media_tags
     BEGIN UPDATE media SET updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) WHERE id = OLD.media_id; END;
   CREATE TRIGGER media_performers_in AFTER INSERT ON media_performers
     BEGIN UPDATE media SET updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) WHERE id = NEW.media_id; END;
   CREATE TRIGGER media_performers_out AFTER DELETE ON media_performers
     BEGIN UPDATE media SET updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) WHERE id = OLD.media_id; END;
   CREATE TABLE shares (
     id TEXT PRIMARY KEY, vault TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL, max_views INTEGER, views INTEGER NOT NULL DEFAULT 0, last_open_at INTEGER,
     revoked_at INTEGER, ended_at INTEGER, purged INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
     items INTEGER NOT NULL DEFAULT 0, kdf TEXT
   );
   CREATE INDEX shares_vault ON shares(vault, created_at);`,
  // 2.13: links anyone can open from outside the home (through the share door)
  `ALTER TABLE shares ADD COLUMN outside INTEGER NOT NULL DEFAULT 0;`,
  // 2.16: opening a link needs proof of its key (and of the password, for password links), not just its address
  `ALTER TABLE shares ADD COLUMN open_hash TEXT;
   ALTER TABLE shares ADD COLUMN pw_hash TEXT;
   ALTER TABLE shares ADD COLUMN pw_fails INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE extract_jobs ADD COLUMN restarts INTEGER NOT NULL DEFAULT 0;`,
];

db.exec('CREATE TABLE IF NOT EXISTS _migrations (v INTEGER)');
const cur = db.prepare('SELECT MAX(v) AS v FROM _migrations').get().v || 0;
for (let i = cur; i < MIGRATIONS.length; i++) {
  db.transaction(() => {
    db.exec(MIGRATIONS[i]);
    db.prepare('INSERT INTO _migrations (v) VALUES (?)').run(i + 1);
  })();
}

// ---------- settings ----------
export const DEFAULT_SETTINGS = {
  'app.name': 'Photos',
  'app.icon': 'flower',
  'app.theme': 'system',
  'lock.grace': 30,
  'lock.maxFails': 10,
  'library.sort': 'added',
  'library.stripGps': true,
  'library.skipDuplicates': true,
  'library.dupThreshold': 6,
  'library.livePairing': true,
  'library.trashDays': 30,
  'library.showDurations': true,
  'library.encrypt': false,
  'split.auto': true,
  'split.direction': 'auto',
  'playback.strategy': 'live',
  'playback.hwaccel': 'auto',
  'playback.maxHeight': 1080,
  'playback.av1Direct': false,
  'import.deleteAfter': false,
  'import.folderAlbums': true,
  'extract.allowLocal': false,
  'extract.maxBytes': 4 * 1024 ** 3,
  'extract.minImage': 300,
  'extract.minVideoSec': 5,
};

const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setStmt = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
const delStmt = db.prepare('DELETE FROM settings WHERE key = ?');

/** optional modules (the download client in full builds) add their own settings */
export function registerSettings(defaults) { Object.assign(DEFAULT_SETTINGS, defaults); }

export function getSetting(key, fallback) {
  const row = getStmt.get(key);
  if (row) return JSON.parse(row.value);
  if (key in DEFAULT_SETTINGS) return DEFAULT_SETTINGS[key];
  return fallback;
}
export function setSetting(key, value) {
  if (value === undefined || value === null) delStmt.run(key);
  else setStmt.run(key, JSON.stringify(value));
}
export function allPublicSettings() {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of db.prepare('SELECT key, value FROM settings').all()) {
    if (r.key.startsWith('auth.') || r.key.startsWith('enc.') || r.key.startsWith('e2e.')) continue;
    out[r.key] = JSON.parse(r.value);
  }
  for (const k of Object.keys(out)) if (k.endsWith('.password') && out[k]) out[k] = '••••••••';
  return out;
}

export const now = () => Date.now();
