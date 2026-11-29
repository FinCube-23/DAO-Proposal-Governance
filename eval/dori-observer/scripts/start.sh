#!/usr/bin/env bash
# Starts the DORI observer container (profile dori-eval) with the env file at PATH.
#   scripts/start.sh PATH_TO_ENV_FILE
# Without an argument: $DORI_OBSERVER_ENV_FILE, then eval/dori-observer/dori-observer.env.
# Touches only the dori-observer compose project; the audit-trail container is not involved.
set -euo pipefail
. "$(dirname "$0")/common.sh"

ENV_FILE="${1:-${DORI_OBSERVER_ENV_FILE:-$DORI_EVAL_DIR/dori-observer.env}}"
ENV_FILE="$(dori_abs "$ENV_FILE")"
if [ ! -f "$ENV_FILE" ]; then
  echo "dori-observer: env file not found: $ENV_FILE" >&2
  echo "  copy $DORI_EVAL_DIR/dori-observer.env.example, fill it in, and pass its path." >&2
  exit 1
fi
if dori_running; then
  echo "dori-observer: already running ($DORI_CONTAINER); stop it first (npm run dori:observer:stop)." >&2
  exit 1
fi

GIT_COMMIT="$(git -C "$DORI_REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
export GIT_COMMIT DORI_OBSERVER_ENV_FILE="$ENV_FILE"
dori_compose up -d --force-recreate dori-observer
echo "dori-observer: started (commit $GIT_COMMIT). Follow it with: docker logs -f $DORI_CONTAINER"
