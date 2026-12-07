# ---- build stage: install node modules (has compilers in case a prebuilt binary is unavailable) ----
FROM node:22-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts skips a dependency's network-dependent preinstall; native modules are rebuilt explicitly
RUN npm ci --omit=dev --ignore-scripts && npm rebuild better-sqlite3 sharp

# ---- runtime ----
FROM node:22-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive
# non-free gives the full Intel media driver (Quick Sync encode on newer iGPUs); Intel drivers exist only on amd64
RUN sed -i 's/^Components: main$/Components: main contrib non-free non-free-firmware/' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && if [ "$(dpkg --print-architecture)" = "amd64" ]; then GPU="intel-media-va-driver-non-free i965-va-driver-shaders"; else GPU=""; fi \
 && apt-get install -y --no-install-recommends \
      ffmpeg libimage-exiftool-perl libheif-examples unar \
      $GPU vainfo \
      ca-certificates openssl tini util-linux \
 && rm -rf /var/lib/apt/lists/*
# cloudflared: gives the share door (links for anyone) a temporary public https address. Pinned and checked.
ARG CLOUDFLARED_VERSION=2026.10.7
RUN ARCH="$(dpkg --print-architecture)" \
 && case "$ARCH" in \
      amd64) SUM=1f99fb518b83dec2ba8d870a7cc991d82a77e6196295a3d2754ba17ab9f91872 ;; \
      arm64) SUM=3df43aedc9ff291d1735b5cb576cb97e0b157488796db2e32b28aecabb445775 ;; \
      *) echo "no cloudflared for $ARCH"; exit 1 ;; \
    esac \
 && node -e "fetch(process.argv[1]).then(r=>{if(!r.ok)throw new Error(r.status);return r.arrayBuffer()}).then(b=>require('fs').writeFileSync('/usr/local/bin/cloudflared',Buffer.from(b)))" \
      "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-${ARCH}" \
 && echo "$SUM  /usr/local/bin/cloudflared" | sha256sum -c - \
 && chmod 755 /usr/local/bin/cloudflared
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY public ./public
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh
ENV NODE_ENV=production PORT=8686 STASH_CONFIG=/config STASH_DOWNLOADS=/downloads STASH_IMPORT=/import \
    LIBVA_DRIVER_NAME=iHD PUID=99 PGID=100
EXPOSE 8686
VOLUME ["/config"]
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/auth/state').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/docker-entrypoint.sh"]
