# Stash Vault Server

The free, self-hosted home server for **[Stash Vault](https://apps.tidewiredigital.com/stash-vault/)**, the private
photo and video vault for iPhone and iPad.

Stash Vault works on its own. The server is optional, and gives your library a home of your own:

- **End-to-end encrypted backups.** The iPhone encrypts everything before it leaves the phone; the server only stores
  ciphertext and never has the key.
- **Free up space.** Keep older items only on the server; they stream back when you open them.
- **Web dashboard.** Backup status, storage and activity at a glance, and your library in any browser. iPhone backups
  are decrypted right in the browser with your recovery key (the page must be opened over `https://`).
- **Send to Server.** Send a page from the app; the server lists the photos and videos it found, and saves the ones
  you pick.
- **Video conversion** with Intel Quick Sync, so everything plays on iPhone.
- **Private by design.** No accounts and no telemetry. The server only talks to your own devices, and to the pages you
  send it.

## Install

### Unraid

**Docker → Add Container**, paste this into **Template**:
`https://raw.githubusercontent.com/tidewiredigital/stash-vault-server/main/unraid/stash-vault.xml`

Check the paths (AppData holds your library), then **Apply**.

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

## About

Built by Tidewire Digital, AI-assisted.

## License

[GNU AGPL-3.0](LICENSE). You can use, change and share it; if you run a modified version for other people, you share your changes too.

© 2026 Tidewire Digital LLC
