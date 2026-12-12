# Changelog

All notable changes to Stash Vault Server. Each version has a Docker image tag
(`ghcr.io/tidewiredigital/stash-vault-server:X.Y.Z`).

## 2.18.2 (2026-12-12)

### Security
- Turning on Require HTTPS signs out every other session, since one made over plain HTTP may have been seen on the
  network. The app signs in again by itself over HTTPS.
- Replacing the end-to-end backup key needs the server password whenever saved notes or passwords would be lost, not
  only when there are backed-up files.
- A backup upload is stopped as soon as it goes over its size limit, instead of after it's on disk. An upload that is
  interrupted or refused leaves nothing behind, and a device that disconnects halfway no longer holds up the next one.
- An unexpected icon name in the web app's settings falls back to the default icon.

## 2.18.1 (2026-12-11)

### Changed
- Send to Server saves images only. A page's videos and video streams are no longer listed or downloaded, and a file
  is checked by its contents, so a video presented as an image is turned away too. The server no longer uses sign-in
  details passed along with a page. This matches the Stash Vault app, which only ever asks the server for images.

## 2.18.0 (2026-12-11)

### New
- Saved passwords from the iOS app's built-in browser are backed up to your server and move between your devices with
  Live Sync. They're sealed on the phone with your end-to-end backup key, so the server stores them but can't read them.
  If two devices change them at the same time, the second one brings in the first one's changes before sending its own,
  so no edit is lost.

## 2.17.1 (2026-12-06)

### New
- Share links for anyone open from outside your home with no setup. The server opens a small "share door" that only
  answers those links, through a temporary Cloudflare quick tunnel (no account, router port or domain). It shuts within
  half a minute of the last such link ending. Links for anyone last 15 minutes, 1 hour or 1 day.
- Shared videos stream in the browser, decrypted piece by piece as they play, so large videos can be shared.
- Secure Notes sync between your devices, end-to-end encrypted.
- The web page offers a last setup step that moves your browser to HTTPS and then turns on Require HTTPS.

### Security
- Opening a share link needs proof of its key, and of the password when it has one. The server keeps only hashes of
  those proofs, so it can check them but can't make them.
- Password guessing is limited per address and across the whole server. Wrong guesses wait longer each time, up to
  15 minutes, and the owner can still sign in.
- Only the real passcode clears the wrong-passcode count, so a decoy passcode can't be used to keep guessing.
- Changing the password signs out every other device.
- Archives that can't be listed, or that would unpack to more than the free space, 200 GB or 100,000 files, are refused.
- Playlists built to slow the server down are handled quickly.
- A job that keeps stopping the server is ended instead of being restarted forever.

### Fixed
- A share link that was turned off no longer shows the "Decrypted in your browser" footer under the error.
- Downloading a long list of items no longer fails quietly.

## 2.12.1 (2026-11-30)
- New Stash Vault icon and logo.
- Stash added to the home-screen icon choices.

## 2.12.0 (2026-11-30)
- Choose where media is stored (Settings > Storage) and move it between drives.
- Zero-knowledge share links.
- Live sync events for the app.
- Security notes (SECURITY.md).

## 2.10.2 (2026-11-30)
- Moves, encryption, resealing, conversion and deletes no longer step on each other.
- Encryption at rest is crash-safe and picks up items imported while it runs.
- Wrong passcodes are limited across sign-ins.
- Archives with links or paths outside their folder are refused.
- Settings and upload checks.

## 2.10.1 (2026-11-30)
- The overview counts end-to-end encrypted iPhone backups.
- Recent activity shows iPhone backups as backups.
- No empty encryption job in Activity.
- README: overview and encryption screenshots.

## 2.10.0 (2026-11-29)
- First public release: a free, self-hosted server for the Stash Vault app, with backups, Send to Server and an
  optional Library folder.
