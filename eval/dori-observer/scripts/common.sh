# Sourced by the dori-observer scripts. Paths are derived from this file, so
# they work from any directory.
DORI_EVAL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
DORI_REPO_DIR="$(cd "$DORI_EVAL_DIR/../.." && pwd)"
DORI_COMPOSE_FILE="$DORI_EVAL_DIR/docker-compose.dori-observer.yml"
DORI_CONTAINER="dori_observer"
DORI_DB_CONTAINER="${DORI_DB_CONTAINER:-audit-trail-pgsqldb}"

# The observer's compose project is separate ("dori-observer"); never `down`
# anything else from here.
dori_compose() {
  docker compose -f "$DORI_COMPOSE_FILE" --profile dori-eval "$@"
}

dori_running() {
  [ -n "$(docker ps -q --filter "name=^${DORI_CONTAINER}\$")" ]
}

# psql inside the audit-trail database container (its own POSTGRES_* variables, no credentials here).
dori_psql() {
  docker exec -i "$DORI_DB_CONTAINER" sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' sh "$@"
}

dori_abs() {
  case "$1" in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$(pwd)" "$1" ;; esac
}
