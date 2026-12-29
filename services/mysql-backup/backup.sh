#!/bin/bash
set -euo pipefail

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }

# If this were set, restic would limit the preview and retention to that one hostname.
unset RESTIC_HOST

# Retention for one server's dumps. The preview and the job both use this list, so the
# preview cannot drift from what the job does. A new deployment has a new hostname, so
# group by path to keep one server's dumps as one history.
retention=(--path /all-databases.sql --group-by paths
  --keep-last 10 --keep-daily 7 --keep-weekly 5 --keep-monthly 12)

# `backup preview` shows what retention would do. It changes nothing.
# Refuse any other argument, so that a typo cannot start a real backup and cleanup.
if [[ $# -gt 0 ]]; then
  if [[ $# -ne 1 || "$1" != preview ]]; then
    echo "usage: backup [preview]" >&2
    exit 2
  fi
  : "${RESTIC_REPOSITORY:?}" "${RESTIC_PASSWORD:?}"
  restic --no-lock snapshots
  listing=$(restic --no-lock snapshots --json)
  # The next run saves a dump before it cleans up, and that dump takes one place under
  # every rule. So count one place fewer here. A list is then the most that the cleanup can
  # remove after one new dump, where a dry run with the full counts could list too little.
  # After two or more new dumps it can remove more than this lists.
  next_run=()
  previous=""
  for word in "${retention[@]}"; do
    if [[ "$previous" == --keep-* ]]; then
      next_run+=("$((word - 1))")
    else
      next_run+=("$word")
    fi
    previous=$word
  done
  for tag in $(grep -oE 'mysql-server:[0-9a-fA-F-]{36}' <<< "$listing" | sort -u); do
    echo
    echo "Retention for ${tag}, dry run."
    echo "It counts one place fewer under every rule, because the next run saves a dump before"
    echo "it cleans up. So this is the most that the next cleanup can remove after one new dump."
    echo "A run that fails after saving its dump cleans nothing up. Every extra dump saved"
    echo "before a cleanup can add to this list:"
    restic --no-lock forget --dry-run --tag "$tag" "${next_run[@]}"
  done
  # Count snapshots, not tags: a snapshot can carry two server IDs. Every snapshot's tags
  # end up on one line here. The arithmetic drops the padding that some `wc` add.
  total=$(( $({ grep -o '"short_id"' <<< "$listing" || true; } | wc -l) ))
  owned=$(( $({ tr '}' '\n' <<< "$listing" | grep -cE '"mysql-server:[0-9a-fA-F-]{36}"' || true; }) ))
  echo
  echo "$((total - owned)) of ${total} snapshots have no mysql-server tag. This job never removes them."
  echo "The job only cleans up the server it backs up. SELECT @@server_uuid there shows which block that is."
  exit 0
fi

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

# MySQL stores this ID with its data. It stays the same across restarts and new
# containers, and every other server has a different one. Retention only removes
# dumps tagged with it, so it cannot touch older backups or another server's.
server_id=""
for attempt in 1 2 3; do
  if server_id=$(timeout --kill-after=30s 5m mysql --ssl-mode=DISABLED --get-server-public-key \
    -h "${MYSQL_HOST}" -u root --batch --skip-column-names -e 'SELECT @@server_uuid'); then
    break
  fi
  log "Reading the MySQL server ID failed (attempt ${attempt}/3)" >&2
  if [[ "$attempt" -lt 3 ]]; then
    sleep 10
  fi
done
if [[ ! "$server_id" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]]; then
  log "No usable MySQL server ID. Nothing was backed up." >&2
  exit 1
fi
server_tag="mysql-server:${server_id}"

log "Dumping all databases and streaming to restic..."
run_restic backup \
  --stdin-from-command \
  --stdin-filename all-databases.sql \
  --tag mysql \
  --tag "$server_tag" \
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
run_restic forget --tag "$server_tag" "${retention[@]}"
# Prune as its own step, on every run. As part of `forget --prune`, a prune that was stopped
# at the deadline never ran again: the retry found nothing left to forget and skipped it,
# and the job reported success.
run_restic prune

log "=== Backup complete ==="
if [[ -n "${HEARTBEAT_URL:-}" ]]; then
  printf 'url = "%s"\n' "$HEARTBEAT_URL" | \
    curl --config - --fail --silent --show-error \
      --connect-timeout 10 --max-time 30 --output /dev/null
  log "Heartbeat sent"
fi
