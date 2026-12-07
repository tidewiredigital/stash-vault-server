#!/bin/sh
set -e
PUID=${PUID:-99}
PGID=${PGID:-100}

# fix ownership only when it differs (fast on large libraries)
if [ "$(id -u)" = "0" ]; then
  if [ "$(stat -c %u /config)" != "$PUID" ] || [ "$(stat -c %g /config)" != "$PGID" ]; then
    echo "Setting ownership of /config to $PUID:$PGID"
    chown -R "$PUID:$PGID" /config
  fi
  [ -d /import ] && chown "$PUID:$PGID" /import 2>/dev/null || true
  # the Library folder: Docker creates a missing host folder owned by root, so Stash couldn't write to it (top folder only)
  if [ -d /library ] && [ "$(stat -c %u /library)" = "0" ]; then chown "$PUID:$PGID" /library 2>/dev/null || true; fi
fi

# Intel iGPU: join the render device's group so VAAPI works as a non-root user
EXTRA=""
for dev in /dev/dri/renderD128 /dev/dri/card0; do
  if [ -e "$dev" ]; then EXTRA="$EXTRA,$(stat -c %g "$dev")"; fi
done
# AMD/older Intel fallback driver if iHD isn't usable
if [ -e /dev/dri/renderD128 ] && command -v vainfo >/dev/null 2>&1; then
  if ! LIBVA_DRIVER_NAME=iHD vainfo --display drm --device /dev/dri/renderD128 >/dev/null 2>&1; then
    export LIBVA_DRIVER_NAME=i965
  fi
fi

export HOME=/tmp
if [ "$(id -u)" = "0" ] && [ "$PUID" != "0" ]; then
  exec setpriv --reuid="$PUID" --regid="$PGID" --groups="$PGID$EXTRA" --inh-caps=-all --bounding-set=-all --no-new-privs node /app/server/index.js
fi
exec node /app/server/index.js
