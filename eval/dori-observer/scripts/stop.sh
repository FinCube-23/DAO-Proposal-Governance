#!/usr/bin/env bash
# Stops the DORI observer gracefully (SIGTERM: pending writes are flushed, a
# "stopped" line is logged) and removes the container. Never touches the
# audit-trail container.
set -euo pipefail
. "$(dirname "$0")/common.sh"

if [ -z "$(docker ps -aq --filter "name=^${DORI_CONTAINER}\$")" ]; then
  echo "dori-observer: not running."
  exit 0
fi
dori_compose stop dori-observer
echo "dori-observer: last lines before the container is removed:"
docker logs --tail 3 "$DORI_CONTAINER" 2>&1 | cut -c1-300 || true
dori_compose rm -f dori-observer >/dev/null
echo "dori-observer: stopped and removed."
