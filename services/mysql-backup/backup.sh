#!/bin/bash
set -euo pipefail

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }

log "=== MySQL backup starting ==="

: "${MYSQL_HOST:?}"
: "${MYSQL_ROOT_PASSWORD:?}"
: "${RESTIC_REPOSITORY:?}"
: "${RESTIC_PASSWORD:?}"
: "${B2_ACCOUNT_ID:?}"
: "${B2_ACCOUNT_KEY:?}"

# The password is already in the runtime environment. Keep it out of the
# mysqldump argument list, including on retries.
export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"

# A B2 request can keep retrying inside restic without returning to the shell.
# End each attempt so a fresh process can reconnect and the daily cron can exit.
run_restic() {
  local attempt exit_code
  for attempt in 1 2 3; do
    if timeout --kill-after=30s 5m restic "$@"; then
      return 0
    else
      exit_code=$?
    fi
    log "restic $1 failed (exit ${exit_code}, attempt ${attempt}/3)" >&2
    if [[ "$attempt" -lt 3 ]]; then
      sleep 10
    fi
  done
  return "$exit_code"
}

log "Checking restic repository..."
# A connection failure is not evidence that the repository is missing. Create
# new repositories explicitly, and leave diagnostic errors on stderr.
run_restic cat config > /dev/null

log "Dumping all databases and streaming to restic..."
run_restic backup \
  --stdin-from-command \
  --stdin-filename all-databases.sql \
  --tag mysql \
  -- mysqldump \
       --ssl-mode=DISABLED \
       --get-server-public-key \
       --single-transaction \
       --lock-tables=false \
       -h "${MYSQL_HOST}" \
       -u root \
       --all-databases

# A dump also succeeds on a copy of the sign-in data that nobody uses any more. The public
# sign-out page names, in a cookie, the Keycloak process that answers people. That process
# keeps rewriting a row with its name in the database it uses, so its row must be here.
# It must also be the only recent row, with coord=1. Two Keycloaks that joined up across
# two databases break one of those, and the page may then name either of them.
# Otherwise stop here. This backup stays, for the other databases, but doesn't count as a
# success, and must not push out older ones that did.
: "${KEYCLOAK_DATABASE:=keycloak}"
: "${KEYCLOAK_REALM_URL:=https://mcp.janejeon.dev/auth/realms/personal}"
if [[ "$KEYCLOAK_DATABASE" != none ]]; then
  serving=$(curl --fail --silent --show-error --connect-timeout 10 --max-time 30 \
    --output /dev/null --dump-header - \
    "${KEYCLOAK_REALM_URL}/protocol/openid-connect/logout" | \
    sed -nE 's/^set-cookie: AUTH_SESSION_ID=[^.;]*\.([^;]+);.*/\1/Ip') || true
  if [[ -z "$serving" ]]; then
    log "Can't tell which Keycloak people use: ${KEYCLOAK_REALM_URL} did not name one." \
      "The backup is saved, but not reported as a success." >&2
    exit 1
  fi
  running=$(timeout --kill-after=30s 5m mysql --ssl-mode=DISABLED --get-server-public-key \
    -h "${MYSQL_HOST}" -u root --batch --skip-column-names "${KEYCLOAK_DATABASE}" \
    -e "SELECT CONCAT(name, ' coord=', coord) FROM JGROUPS_PING WHERE last_update > UNIX_TIMESTAMP() - 120") || \
    running="nothing, because the query failed"
  if [[ "$running" != "$serving coord=1" ]]; then
    found=${running//$'\n'/, }
    log "People reach the Keycloak named ${serving}. Only that one should be running on" \
      "'${KEYCLOAK_DATABASE}' here, with coord=1. Found: ${found:-none}." \
      "The backup is saved, but not reported as a success." >&2
    exit 1
  fi
fi

log "Applying retention policy (keep-last 10, daily 7, weekly 5, monthly 12)..."
run_restic forget --keep-last 10 --keep-daily 7 --keep-weekly 5 --keep-monthly 12 --prune

log "=== Backup complete ==="
if [[ -n "${HEARTBEAT_URL:-}" ]]; then
  printf 'url = "%s"\n' "$HEARTBEAT_URL" | \
    curl --config - --fail --silent --show-error \
      --connect-timeout 10 --max-time 30 --output /dev/null
  log "Heartbeat sent"
fi
