#!/bin/bash
set -euo pipefail

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }

retention=(--keep-last 10 --keep-daily 7 --keep-weekly 5 --keep-monthly 12)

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
  for tag in $(grep -oE 'mysql-server:[0-9a-fA-F-]{36}' <<< "$listing" | sort -u); do
    echo
    echo "Retention for ${tag}, dry run:"
    restic --no-lock forget --dry-run --tag "$tag" --path /all-databases.sql \
      --group-by paths "${retention[@]}"
  done
  total=$({ grep -o '"short_id"' <<< "$listing" || true; } | wc -l)
  owned=$({ grep -oE '"mysql-server:[0-9a-fA-F-]{36}"' <<< "$listing" || true; } | wc -l)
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
if [[ ! "$server_id" =~ ^[0-9a-fA-F-]{36}$ ]]; then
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

log "Applying retention policy (keep-last 10, daily 7, weekly 5, monthly 12)..."
# Each run has a new hostname, so group by path to keep this server's dumps as one history.
run_restic forget --tag "$server_tag" --path /all-databases.sql --group-by paths \
  "${retention[@]}" --prune

log "=== Backup complete ==="
if [[ -n "${HEARTBEAT_URL:-}" ]]; then
  printf 'url = "%s"\n' "$HEARTBEAT_URL" | \
    curl --config - --fail --silent --show-error \
      --connect-timeout 10 --max-time 30 --output /dev/null
  log "Heartbeat sent"
fi
