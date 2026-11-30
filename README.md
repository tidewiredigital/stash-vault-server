# Stash Vault Server

The free, self-hosted home server for **[Stash Vault](https://apps.tidewiredigital.com/stash-vault/)**, the private
photo and video vault for iPhone and iPad.

Stash Vault works on its own. The server is optional, and gives your library a home of your own.

![The web dashboard overview: backups, storage, library and server health at a glance](screenshots/web-overview.jpg)

## Features

| | |
|---|---|
| **End-to-end encrypted backups** | Your iPhone encrypts everything before it leaves the phone. The server only stores encrypted files and never has the key. |
| **Free up space** | Keep older items only on the server. They stream back to the app when you open them. |
| **Web dashboard** | Browse, search and organize your library from any computer: albums, people, tags, favorites, split view. Encrypted iPhone backups open right in the browser with your recovery key. |
| **Send to Server** | Send a page from the app; the server lists the photos and videos it found and saves the ones you pick. New items are encrypted automatically. |
| **Library folder** | Keep your files on the array instead of the cache drive, and move them back and forth any time. |
| **Video conversion** | Intel Quick Sync (or CPU) converts videos so everything plays on iPhone. |
| **Private by design** | No accounts, no telemetry. The server only talks to your own devices and the pages you send it. |

![Your library in any browser](screenshots/web-photos.jpg)

![End-to-end encrypted backups stay locked on the server until you unlock them in your browser](screenshots/web-encrypted-collections.jpg)

## Install

### Unraid

Open the **Apps** tab, search for **Stash Vault**, and click **Install**. Check the paths (AppData holds your library),
then **Apply**.

### Docker

```bash
docker run -d --name stash-vault \
  -p 8686:8686 \
  -v /path/to/stash-vault:/config \
  --device /dev/dri \
  --restart unless-stopped \
  ghcr.io/tidewiredigital/stash-vault-server:latest
```

Leave out `--device /dev/dri` if you have no Intel GPU.

## Connect the app

1. Open `http://YOUR-SERVER-IP:8686` in a browser and create your account.
2. In Stash Vault: **Settings → Link a Stash Server**, enter the same address, and sign in. The app switches to HTTPS
   on the same port and pins the server's certificate.
3. Save your **recovery key** somewhere safe. It's the only way to open your backups on a new device.

To reach the server away from home, use a private network such as Tailscale or WireGuard rather than opening a port
on your router.

## Updating

Unraid: **Docker → Check for Updates**. Docker: `docker pull ghcr.io/tidewiredigital/stash-vault-server:latest` and
recreate the container. Your library and settings live in `/config` and are kept.

## Support

[apps.tidewiredigital.com/stash-vault/support](https://apps.tidewiredigital.com/stash-vault/support/) ·
support@tidewiredigital.com

## License

[GNU AGPL-3.0](LICENSE). You can use, change and share it; if you run a modified version for other people, you share your changes too.

© 2026 Tidewire Digital LLC
