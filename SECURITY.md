# Security in Stash Vault

This document explains how Stash Vault (the iPhone and iPad app) and Stash Vault Server (this repository) protect
your photos and videos, what they don't protect against, and how to report a problem. It describes what the code
does today; where something is a limitation, it says so.

## Reporting a vulnerability

Please open a GitHub issue in this repository marked **security**, or email the address listed on the website
([apps.tidewiredigital.com/stash-vault](https://apps.tidewiredigital.com/stash-vault/)). If the details could put
users at risk before a fix is out, use email, or open an issue that only says you have something to report and
we'll arrange a private channel. Please include the version (app and/or server), what you did, and what happened.

## What Stash is designed to protect against

- **Someone who picks up your unlocked phone and opens Stash.** The vault needs its own passcode (or Face ID /
  Touch ID, which unlocks a passcode stored for that purpose).
- **Someone who copies the app's files** (from a backup, a lost device, or forensic tools without your passcode).
  Every photo, video, thumbnail and the library database are encrypted; the key that opens them is stored only in
  wrapped form.
- **Your own server, or whoever runs or breaks into it.** With end-to-end encrypted backups (on by default), the server stores only ciphertext and never has the key.
- **Someone forcing you to open the app.** An optional decoy passcode opens a separate, harmless vault.
- **People who receive a share link** only see what you shared, only until the link ends.

## What Stash does not protect against

- **A compromised device.** Malware or a jailbreak that can read memory while Stash is unlocked can see what you
  see. Stash can't defend against a compromised operating system.
- **A weak passcode combined with a copy of the device's Secure Enclave secret.** The vault key is wrapped with a
  key made from your passcode *and* a secret held in the Secure Enclave, so offline guessing needs the device
  itself. A 4-digit passcode is still only 10,000 possibilities for someone who can make guesses on your unlocked
  device; use 6 digits if that matters to you.
- **Screenshots and screen recordings you make yourself.** Screenshots go to Photos unencrypted (Stash warns you).
  "Hide While Recording" covers the app during screen recording, AirPlay mirroring and screen sharing.
- **Metadata on the server.** Even with end-to-end backups, the server sees item names, albums, people, tags,
  captions, favorites, dates, sizes and media types (it uses them to organize your library), and when your devices
  connect.
- **The decoy vault is not cryptographically hidden.** It has its own key and can never open the main vault, but a
  forensic look at the device can tell that a second vault exists.
- **Plain-HTTP connections.** If you link a server by typing `http://` yourself, the connection isn't encrypted.
  The app links over HTTPS by default.

## On the iPhone / iPad

**Files.** Each vault has its own random 256-bit key. Every photo, video and thumbnail is encrypted with
AES-256-GCM in 1 MB chunks (so videos can seek without decrypting everything). Each chunk is authenticated together
with the file's header, its position and whether it is the last chunk, so chunks can't be reordered, swapped
between files or cut off without detection. The library database (names, albums, people, tags, Secure Notes and saved passwords) is encrypted with
the same key and only opened in memory while the vault is unlocked. The vault folders are excluded from iCloud and
computer backups.

**Keys.** The vault key never leaves the device. It is stored in the Keychain ("this device only") only wrapped
with AES-GCM under a key derived with HKDF-SHA256 from PBKDF2-HMAC-SHA256 of your passcode (200,000 iterations,
random salt) combined with a secret obtained from a Secure Enclave key (where the device has one). The passcode
itself is never stored. When the vault locks, the key is removed from memory as soon as no background task still
needs it.

**Passcode attempts.** After 5 wrong passcodes, Stash waits 30 seconds, doubling up to 15 minutes. The counter is
kept in the Keychain and timed with a clock that can't be changed in Settings, so changing the date doesn't end a
lockout.

**Face ID / Touch ID.** If you turn it on, the passcode is stored in the Keychain with an access control that
requires the current enrolled biometrics (and a device passcode). Adding a new face or fingerprint invalidates it.

**Decoy vault (Stash Pro).** A second passcode opens a separate vault with its own key. The main vault keeps a copy
of the decoy's key (so it can change the decoy's passcode); the decoy has no way to reach the main key. The server
link, share links, live sync and the password manager are only available in the main vault; the decoy vault has no
saved passwords at all.

**Break-in alerts (Stash Pro).** When someone enters a wrong passcode, Stash can take a photo with the front
camera. Because this happens while the vault is locked, the log and photos are encrypted with a separate key kept
in the Keychain (this device only), not with your passcode. Anyone who can unlock the vault can see and delete them.

**Passwords (Stash Pro, app 3.34).** The password manager only works inside Stash's own browser. Saved logins live in
the vault's encrypted library database. Stash has no AutoFill extension and never gives logins to iOS AutoFill, the
Passwords app or other apps. The script that notices login fields runs in Stash's own isolated JavaScript world (the
page can't see it, call it or send messages as it) and only in the page's main frame, never in embedded frames. Which
site a login belongs to comes from WebKit's record of the page's origin, never from anything the page says. A login
is offered on its own site and that site's subdomains, and it is only filled when you tap it; on a page without HTTPS
Stash asks first. Showing, copying or exporting a password asks for Face ID or the passcode (one check covers a
minute). Copied passwords stay on the device (no Handoff) and clear from the clipboard after 2 minutes. A CSV export
is not encrypted, Stash says so before writing it, and it deletes its own copy as soon as the share sheet closes.
Weak and reused password checks run on the device; passwords are never sent to a breach-checking service.

**Backup file and iCloud backups.** A backup file contains your encrypted items re-encrypted with a random file key,
which is wrapped with a key derived from your backup password using PBKDF2-HMAC-SHA256 (600,000 iterations). iCloud
backups (Stash Pro) write the same file to iCloud Drive; Apple stores only that encrypted file. For automatic
backups the backup password is kept in this device's Keychain. Without the password, a backup can't be restored by
anyone, including us.

**No accounts, no analytics.** The app has no Stash account and sends no analytics. It talks to the App Store (for
Stash Pro), to your own server if you link one, and to web pages you open in its browser.

## Between the app and your server

**Connection.** The server makes its own self-signed certificate. When you link it, the app shows the certificate's
fingerprint for you to compare with the server's log, then pins it: from then on the app only talks to a server
presenting exactly that certificate. A certificate from a real certificate authority (for example behind your own
reverse proxy) is accepted the normal way. Plain HTTP is only used if you type `http://` yourself.

**End-to-end encrypted backups (default).** Before upload, the app re-encrypts each file and thumbnail with a
separate random 256-bit backup key, in the same chunked AES-256-GCM format. The server stores these bytes as they
are and cannot read them. The backup key is stored on the server only wrapped (AES-GCM) with a key derived from your
recovery key (HKDF-SHA256 of a 160-bit random code); the recovery key itself is shown to you once and never sent.
Duplicate detection uses an HMAC of the file's hash under the backup key, so the server can spot re-uploads without
learning the real hash. The web interface can open these backups in your browser after you enter the recovery key;
decryption happens in the browser.

**Secure Notes and passwords on the server.** Notes (server 2.17+) and saved passwords (server 2.18+) are sealed with
the same backup key before upload: one encrypted index for the notes plus one encrypted file per attachment, and one
encrypted index for the passwords. The server stores them as they are and can't read them, and nothing is sent until
the backup key exists. The password index carries a version number: a device that sends a copy based on an older
version is turned away, brings in the newer copy, merges and tries again, so two devices never overwrite each other.
If the backup key is replaced, the server deletes the notes and passwords sealed with the old one.

**Built-in Tailscale (app 3.33, optional, off by default).** The app can join your own tailnet with Tailscale's
open-source TailscaleKit to reach your server away from home. It is not a VPN: only the app's connections to your
server go through it, and sign-in happens on Tailscale's own page with your Tailscale account. Tailscale encrypts
that traffic end to end.

**Server credentials on the phone.** The server username, password and passcode are kept in the Keychain, sealed
with the main vault's key, so they are only usable while the main vault is open.

## On the server

**Sign-in.** One account with a password and a 4- or 6-digit passcode, stored as scrypt hashes. Sessions are random
tokens in an HTTP-only cookie (stored hashed). Signed-in sessions lock after a period of inactivity and need the
passcode again. Changing the password, or turning on Require HTTPS, signs out every other session.

**Attempt limits.** Wrong passwords: from one address, after 5 the address is blocked for 30 seconds, doubling up to
15 minutes; across all addresses, after 20 wrong passwords in 15 minutes every attempt is slowed and wrong ones are
refused (the right password still works, so another device on your network can't lock you out). Wrong passcodes are
counted for the whole server (not per sign-in, and kept across restarts): after 5, a wait of 30 seconds doubling up
to 1 hour; by default a session with 10 wrong passcodes is signed out and needs the password. Every wrong password, passcode and
biometric attempt is logged as a break-in attempt.

**Server-side encryption (optional).** Files that arrive on the server itself (not end-to-end backups) can be
encrypted at rest with AES-256-GCM in chunks. That key is wrapped with a key derived from your server password
(scrypt) and is held in memory while the server runs. This protects the files on disk (for example a pulled drive),
not against someone with control of the running server.

**Decoy vault on the server.** The server also supports a decoy passcode. A decoy session only ever sees the decoy
vault's items, events, share links and changes; main-vault-only settings answer "not found". Both vaults are in the
same database, so this separation is enforced by the server's code, not by encryption.

**Hardening.** The server ignores `X-Forwarded-*` headers (it doesn't trust what clients claim), refuses
cross-site API requests, sends `nosniff`, `no-referrer`, `frame-ancestors` and `noindex` headers, serves API
responses with a sandboxing Content-Security-Policy, creates its files readable only by its own user, and refuses
server-side fetches of addresses on your local network by default (so a web page can't make the server reach your router or
itself). An optional setting rejects plain-HTTP connections.

## Private share links (Stash Pro, server 2.11+)

A share link lets someone without Stash see photos or videos you choose, until the link ends.

- **Encrypted on your device.** For each link the app makes a fresh random 256-bit key. The content key is derived
  from it with HKDF-SHA256 (bound to the link's ID). Each photo, video and thumbnail is encrypted with AES-256-GCM in
  1 MB chunks, each chunk bound to the link, the file and its position; the list of items (names like "Photo 1",
  types, sizes and the title you typed) is encrypted the same way. Photos are re-saved without their location and
  camera details. Videos are copied without their location and other personal metadata (Apple's "for sharing"
  metadata filter; the picture and sound are copied as they are, not re-encoded). With Smooth Playback (the default), a video above 1080p or about 8 Mbps is instead
  re-encoded on the device into a new 1080p H.264/AAC file (about 6 Mbps, standard colour), which carries no metadata
  from the original at all; Original shares the file as described above. A video in a format that can't be
  rewritten this way (for example MKV or WebM) is refused instead of being shared with its metadata. The plain copy
  made for this exists only in the app's temporary folder and is deleted right after encryption.
- **The server never has the key.** The link looks like `https://your-server/s/<id>#<key>`. The key is in the part
  after `#` (the fragment), which browsers do not send to servers. The server stores only the encrypted pieces and
  can't open them. Link IDs are 128 random bits.
- **Optional password.** With a password, the content key also depends on PBKDF2-HMAC-SHA256 of the password
  (600,000 iterations, random salt). The server stores only the salt and iteration count. The password is never
  sent anywhere; a wrong password fails to decrypt in the viewer's browser.
- **Decryption in the browser.** The viewer page (`/s/<id>`) is a fixed page with a strict Content-Security-Policy
  (scripts and connections only to the same server, no framing, no external resources) and is not cached. It uses
  the browser's built-in WebCrypto. Since server 2.14, videos stream: a service worker (`/s/sw.js`, same origin)
  fetches only the encrypted 1 MB chunks being played (HTTP range requests), checks and decrypts each one, and hands
  the plain bytes to the video player; nothing is stored. The page gives the worker the content key as raw bytes in
  memory (Safari can't pass a key object to a worker); it never leaves the browser. A single video can be up to 10 GB
  and a link up to 20 GB. Browsers without service workers decrypt videos of up to 512 MB in memory instead.
  A view's token stays valid while it's in use (so a long video can be watched to the end) and lapses after
  20 minutes (links for anyone) or an hour unused, never later than the link's end.
  Browsers only offer WebCrypto on `https://` pages.
- **Ending a link.** A link ends after 15 minutes, 1 hour or 1 day (links for anyone), or 1 hour, 1 day, 7 days or 30 days (home-only links), optionally after a number of views, or
  when you turn it off in the app (allowed with or without Stash Pro). Each view is counted on the server atomically
  when the page opens the link; looking at a link's preview or its information doesn't use a view. When a link ends,
  the server answers "gone" (HTTP 410) and deletes its encrypted pieces: immediately when you turn it off, and within
  minutes after expiry (a clean-up runs every 5 minutes and whenever a link is made). A view that was already let in
  can finish loading for up to an hour. A small record (no content) is kept for up to a week so the app can show that
  the link ended, then deleted.
- **Links for anyone and the share door (server 2.13+).** A link is either for your home network (it starts with the
  address your device uses, and lasts up to 30 days) or for anyone (it lasts 15 minutes, 1 hour or 1 day). Links for
  anyone open through the share door: a second web server inside the container that listens on the container's
  loopback only and serves just the viewer page, its two files and `/api/s/` for links made for anyone; every other
  path, every home-only link and every method other than GET/HEAD/POST answers "not found". A Cloudflare quick tunnel
  (`cloudflared`, pinned version and checksum in the image) connects out to Cloudflare and gives the door a random
  `https://….trycloudflare.com` address. The door and tunnel run only while a link for anyone is alive (or its last
  view is still loading, at most 20 minutes) and are stopped within 30 seconds after that; each opening gets a new
  address. Cloudflare carries the encrypted pieces and the viewer page over HTTPS; it never sees the key (the
  fragment), but, like any host of the page, it is trusted to deliver the page unmodified. Visitors are rate limited
  by the address Cloudflare reports. Quick tunnels are a free Cloudflare service without an uptime promise: if one
  can't open, making the link fails and nothing is shared. You can turn links for anyone off, or use your own address.
- **What the server and its operator can see.** When a link was made and when it ends, how many items and bytes it
  holds, whether it has a password, and how often it was opened (and, like any web server, the addresses that
  connect). Not the photos, videos, their names or the title.
- **Abuse limits.** The public part needs no sign-in and is rate limited per address: 120 page loads, 40 opens and
  3,000 file downloads per 10 minutes, and an address that asks for 20 links that don't exist in 10 minutes is
  blocked for the rest of that window (guessing IDs). There is also a server-wide limit. Behind a reverse proxy every
  visitor shares the proxy's address, so these limits apply to all visitors together. Uploads are refused unless
  they are in the encrypted share format; a link holds at most 200 items and 2 GB, and all links together at most
  20 GB by default.
- **Only you can list links.** Listing, making and turning off links needs a signed-in session, and each vault
  (main and decoy) only sees its own links. In the app, the list of links you made (including their keys, so you can
  copy a link again) is stored encrypted with that vault's key.
- **Who can open the link.** Whoever has the whole link, until it ends: treat it like the photos themselves. The
  link only works where your server's address can be reached. If your server is only on your home network or your
  Tailscale network, people elsewhere can't open it; the app tells you this. If the server uses its own certificate,
  browsers show a warning first. To share with people outside your network, put the server behind a reverse proxy
  with a real certificate and forward only `/s/`, `/share/` and `/api/s/` to it, rather than exposing the whole
  server.

## Live sync (Stash Pro, server 2.11+)

While Stash is open and unlocked on two devices, a change on one appears on the other within a few seconds. Each
device keeps a connection to the server's event stream; the server only says "something changed" (per vault: the
decoy vault never hears about the main vault, or the other way round), and the device then asks what changed. Only
the metadata the server already had moves (favorites, captions, names, trash, albums, people, tags) along with new
items; end-to-end encrypted files stay encrypted and are opened only on devices with the backup key. Live sync stops
when the app goes to the background, locks, switches to the decoy vault, or when Stash Pro ends; the regular backup
keeps working. An item deleted for good on one device is deleted on the others too (or moved to Recently Deleted
there if it wasn't already in the trash). Saved passwords move the same way (server 2.18+): the server only announces
that the sealed password index changed, and each device fetches it, opens it with the backup key and merges it with
its own (the newer edit wins; a delete wins over older edits).

## Algorithms at a glance

| Purpose | Algorithm |
|---|---|
| Files, thumbnails, database (device) | AES-256-GCM, 1 MB chunks, chunk position bound as associated data |
| Vault key wrapping | AES-256-GCM; key = HKDF-SHA256(PBKDF2-HMAC-SHA256(passcode, 200,000) ‖ Secure Enclave secret) |
| End-to-end backups | AES-256-GCM chunks with a separate backup key; key wrapped under HKDF-SHA256 of the recovery key |
| Backup file / iCloud backups | AES-256-GCM; file key wrapped under PBKDF2-HMAC-SHA256(password, 600,000) |
| Server sign-in | scrypt (N=16384, r=8, p=1) for password and passcode |
| Server encryption at rest | AES-256-GCM chunks; key wrapped under scrypt (N=32768) of the server password |
| App ↔ server | TLS 1.2+ with the server's certificate pinned by SHA-256 fingerprint |
| Share links | AES-256-GCM chunks; key = HKDF-SHA256(random 256-bit link key [‖ PBKDF2-HMAC-SHA256(password, 600,000)]) |
| Secure Notes and passwords on the server | AES-256-GCM chunks with the end-to-end backup key |
| Generated passwords | `SecRandomCopyBytes`, without modulo bias |

All randomness comes from the operating system's secure random generator (`SecRandomCopyBytes`, CryptoKit, and
Node.js `crypto.randomBytes` / WebCrypto).
