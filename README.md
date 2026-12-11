<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/stash-lockup-dark.svg">
    <img src="brand/stash-lockup-light.svg" alt="Stash Vault" width="420">
  </picture>
</p>

# Stash Vault Server

The free, self-hosted home server for **[Stash Vault](https://apps.tidewiredigital.com/stash-vault/)**, the private
photo and video vault for iPhone and iPad.

Stash Vault works on its own. The server is optional, and gives your library a home of your own.

![The web dashboard overview: backups, storage, library and server health at a glance](screenshots/web-overview.jpg)

## Features

| | |
|---|---|
| **End-to-end encrypted backups** | Your iPhone encrypts everything before it leaves the phone: photos, videos, Secure Notes and saved passwords. The server only stores encrypted files and never has the key. |
| **Free up space** | Keep older items only on the server. They stream back to the app when you open them. |
| **Web dashboard** | Browse, search and organize your library from any computer: albums, people, tags, favorites, split view. Encrypted iPhone backups open right in the browser with your recovery key. |
| **Send to Server** | Send a page from the app; the server lists the photos and videos it found and saves the ones you pick. New items are encrypted automatically. |
| **Library folder** | Your photos and videos live on a storage drive (by default a share on the array), not the cache drive. See where they are and move them back and forth any time in Settings → Storage. |
| **Video conversion** | Intel Quick Sync (or CPU) converts videos so everything plays on iPhone. |
| **Private share links** | Share photos and videos with a link, with an optional password. Links for anyone open from anywhere with no setup and end within 15 minutes to a day; links for your home network can last up to a month. The app encrypts them before upload and the key stays in the link, so this server can't see them. |
| **Live sync** | With the app open on your iPhone and iPad, changes on one show up on the other within seconds, including the logins saved in the app's browser. |
| **Secure Notes and passwords** | The app's encrypted notes and the passwords saved in its browser are backed up here too, sealed on the phone so the server can't read them, and come back on your other devices. If two devices change passwords at the same time, neither change is lost. |
| **Reach it from anywhere** | The app has Tailscale built in: turn it on in the app and sign in to your own Tailscale account, and it reaches this server away from home. No Tailscale app, no VPN and no open router ports. |
| **Private by design** | No accounts, no telemetry. The server only talks to your own devices and the pages you send it. |

![Your library in any browser](screenshots/web-photos.jpg)

![End-to-end encrypted backups stay locked on the server until you unlock them in your browser](screenshots/web-encrypted-collections.jpg)

## Install

### Unraid

Open the **Apps** tab, search for **Stash Vault**, and click **Install**. Check the paths, then **Apply**. **AppData** holds the database and settings;
**Library folder** (default `/mnt/user/stash/`, a share on the array) holds your photos and videos.

### Docker

```bash
docker run -d --name stash-vault \
  -p 8686:8686 \
  -v /path/to/stash-vault:/config \
  -v /path/on/storage/stash:/library \
  --device /dev/dri \
  --restart unless-stopped \
  ghcr.io/tidewiredigital/stash-vault-server:latest
```

Leave out `--device /dev/dri` if you have no Intel GPU. `/library` is where your photos and videos are stored;
without it they stay in `/config`. Settings → Storage on the web page shows where they are and moves them either way.

## Connect the app

1. Open `http://YOUR-SERVER-IP:8686` in a browser and create your account. The last setup step offers to move your
   browser to HTTPS and then require HTTPS.
2. In Stash Vault: **Settings → Link a Stash Server**, enter the same address, and sign in. The app switches to HTTPS
   on the same port and pins the server's certificate.
3. Save your **recovery key** somewhere safe. It's the only way to open your backups on a new device.

To reach the server away from home, turn on **Settings → Server Settings → Tailscale** in the app and sign in with
your Tailscale account (the server needs to be on the same tailnet, for example with Unraid's Tailscale plugin). The
app switches between your home address and Tailscale by itself. Any other private network, such as WireGuard, works
too. Don't open a port on your router for it.

**Sharing with people outside your home needs no setup.** When you make a share link for "Anyone with the Link", the
server opens its *share door*: a separate little web server that only answers links made for anyone (nothing else on
your server exists there), reachable through a temporary `https://….trycloudflare.com` address from a Cloudflare
quick tunnel (an outgoing connection: no account, router port or domain). The door shuts within half a minute of the
last such link ending, and these links last 15 minutes, 1 hour or 1 day at most. You can turn this off in the app
(Settings → Share Links → Allow Links for Anyone), or enter your own public address there instead (a reverse proxy
with a real certificate that forwards only `/s/`, `/share/` and `/api/s/`). Links made for your home network only open
where your server can be reached.

## Security

How the app and server protect your library, what they don't protect against, and how to report a vulnerability:
see [SECURITY.md](SECURITY.md).

## Updating

Unraid: **Docker → Check for Updates**. Docker: `docker pull ghcr.io/tidewiredigital/stash-vault-server:latest` and
recreate the container. Your settings live in `/config` and your photos and videos in `/library` (or `/config` if you didn't map one); both are kept.

## Support

[apps.tidewiredigital.com/stash-vault/support](https://apps.tidewiredigital.com/stash-vault/support/) ·
support@tidewiredigital.com

## License

[GNU AGPL-3.0](LICENSE). You can use, change and share it; if you run a modified version for other people, you share your changes too.

© 2026 Tidewire Digital LLC
