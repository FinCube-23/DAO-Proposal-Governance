#!/usr/bin/env bash
# 20-second smoke run of the observer against a minimal replay server.
#   scripts/smoke.sh PATH_TO_ENV_FILE
# The env file supplies the database, DORI_CANONICAL_RPC_URL (real Sepolia),
# the subgraph URL and the usual DORI_* settings. The smoke run overrides only
# what points at the replay server: DORI_WS_URL, DORI_RPC_URL, DORI_HEAD_RPC_URL
# (host.docker.internal), the backfill range and two poll intervals.
# It resets the dori_* tables first, leaves the run's rows in place for
# inspection, and exits 1 if no event was admitted.
#   DORI_SMOKE_SECONDS   observation time, default 20
#   REPLAY_PORT          default 18545
#   REPLAY_DROP_WS_EVERY drop every n-th WebSocket notification, default 0
#   DORI_SMOKE_KEEP_LOG  copy the observer's log to this file
set -euo pipefail
. "$(dirname "$0")/common.sh"

BASE_ENV="${1:-${DORI_OBSERVER_ENV_FILE:-$DORI_EVAL_DIR/dori-observer.env}}"
BASE_ENV="$(dori_abs "$BASE_ENV")"
[ -f "$BASE_ENV" ] || { echo "dori-observer smoke: env file not found: $BASE_ENV" >&2; exit 1; }
SECONDS_TO_RUN="${DORI_SMOKE_SECONDS:-20}"
export REPLAY_PORT="${REPLAY_PORT:-18545}"
REPLAY_FROM="${REPLAY_FROM_BLOCK:-8982308}"
REPLAY_WINDOW="${REPLAY_WINDOW:-1200}"
export REPLAY_FROM_BLOCK="$REPLAY_FROM" REPLAY_WINDOW

WORK="$(mktemp -d)"
REPLAY_PID=""
cleanup() {
  [ -n "$REPLAY_PID" ] && kill "$REPLAY_PID" 2>/dev/null || true
  dori_running && "$(dirname "$0")/stop.sh" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# 1. replay server on the host
node "$DORI_EVAL_DIR/smoke/replay-server.js" > "$WORK/replay.log" 2>&1 &
REPLAY_PID=$!
for _ in $(seq 1 50); do
  grep -q '"event":"listening"' "$WORK/replay.log" 2>/dev/null && break
  kill -0 "$REPLAY_PID" 2>/dev/null || { echo "replay server failed:" >&2; cat "$WORK/replay.log" >&2; exit 1; }
  sleep 0.2
done
grep -q '"event":"listening"' "$WORK/replay.log" || { echo "replay server did not start" >&2; exit 1; }
echo "smoke: replay server up on :$REPLAY_PORT ($(grep -o '"events":[0-9]*' "$WORK/replay.log" | head -1) in blocks $REPLAY_FROM..$((REPLAY_FROM + REPLAY_WINDOW)))"

# 2. env file = base file with the replay settings overridden (mode 600, removed on exit)
RUN_ENV="$WORK/observer.env"
( umask 077
  grep -Ev '^(DORI_WS_URL|DORI_RPC_URL|DORI_HEAD_RPC_URL|DORI_BACKFILL_FROM_BLOCK|DORI_BACKFILL_TO_BLOCK|DORI_BACKFILL_INTERVAL_MS|DORI_SUBGRAPH_POLL_MS)=' "$BASE_ENV" > "$RUN_ENV" || true
  cat >> "$RUN_ENV" <<OVERRIDES
DORI_WS_URL=ws://host.docker.internal:$REPLAY_PORT
DORI_RPC_URL=http://host.docker.internal:$REPLAY_PORT
DORI_HEAD_RPC_URL=http://host.docker.internal:$REPLAY_PORT
DORI_BACKFILL_FROM_BLOCK=$REPLAY_FROM
DORI_BACKFILL_TO_BLOCK=$((REPLAY_FROM + REPLAY_WINDOW))
DORI_BACKFILL_INTERVAL_MS=2000
DORI_SUBGRAPH_POLL_MS=1000
OVERRIDES
)

# 3. clean tables, start the observer
"$(dirname "$0")/reset.sh"
"$(dirname "$0")/start.sh" "$RUN_ENV"

echo "smoke: observing for ${SECONDS_TO_RUN}s ..."
sleep "$SECONDS_TO_RUN"
if ! dori_running; then
  echo "smoke: the observer is not running; its log:" >&2
  docker logs --tail 30 "$DORI_CONTAINER" 2>&1 | cut -c1-400 >&2
  exit 1
fi

# 4. state counts, then stop (SIGTERM) and keep the final lines
echo "smoke: state counts after ${SECONDS_TO_RUN}s"
dori_psql -f - < "$DORI_EVAL_DIR/sql/state_counts.sql"
ADMITTED="$(dori_psql -At -c "SELECT count(*) FROM dori_events WHERE state='ADMITTED'")"
docker logs "$DORI_CONTAINER" > "$WORK/observer.log" 2>&1 || true
echo "smoke: observer output (JSON lines): $(grep -c '"event":"state_change"' "$WORK/observer.log") state_change lines, first lines:"
grep -E '"event":"(config|ready)"' "$WORK/observer.log" | cut -c1-600
[ -n "${DORI_SMOKE_KEEP_LOG:-}" ] && cp "$WORK/observer.log" "$DORI_SMOKE_KEEP_LOG"
"$(dirname "$0")/stop.sh"
kill "$REPLAY_PID" 2>/dev/null || true
wait "$REPLAY_PID" 2>/dev/null || true
REPLAY_PID=""
echo "smoke: replay server $(grep '"event":"summary"' "$WORK/replay.log" | sed 's/^{[^,]*,"event":"summary",//; s/}$//')"

if [ "${ADMITTED:-0}" -gt 0 ]; then
  echo "smoke: OK, $ADMITTED events admitted. Clear them with: npm run dori:observer:reset"
else
  echo "smoke: FAILED, no event was admitted" >&2
  exit 1
fi
