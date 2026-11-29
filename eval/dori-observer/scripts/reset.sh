#!/usr/bin/env bash
# Truncates the three dori_* tables (sql/reset_dori.sql) and nothing else.
# Refuses while the observer runs.
set -euo pipefail
. "$(dirname "$0")/common.sh"

if dori_running; then
  echo "dori-observer: refusing to reset while $DORI_CONTAINER is running (npm run dori:observer:stop)." >&2
  exit 1
fi
dori_psql < "$DORI_EVAL_DIR/sql/reset_dori.sql"
echo "dori-observer: dori_events, dori_observations, dori_admissions truncated."
