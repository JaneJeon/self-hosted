#!/bin/bash
set -euo pipefail

test_root=$(mktemp -d)
trap 'rm -rf "$test_root"' EXIT
mkdir -p "$test_root/bin"

cat > "$test_root/bin/restic" <<'STUB'
#!/bin/bash
set -eu
operation=$1
printf '%s\n' "$operation" >> "$CASE_DIR/calls"
printf '%s\n' "$*" >> "$CASE_DIR/arguments"
[[ -z "${RESTIC_HOST:-}" ]] || touch "$CASE_DIR/restic-host-seen"
count=0
[[ ! -f "$CASE_DIR/$operation" ]] || read -r count < "$CASE_DIR/$operation"
count=$((count + 1))
printf '%s\n' "$count" > "$CASE_DIR/$operation"
case "$SCENARIO:$operation" in
  transient:cat)
    if [[ "$count" -eq 1 ]]; then
      echo 'fixture network error' >&2
      exit 1
    fi
    ;;
  stalled_once:cat)
    if [[ "$count" -eq 1 ]]; then
      /usr/bin/sleep 30
    fi
    ;;
  stalled:cat) /usr/bin/sleep 30 ;;
  missing:cat) echo 'fixture repository missing' >&2; exit 10 ;;
  backup_failed:backup) exit 1 ;;
  retention_failed:forget) exit 1 ;;
  prune_failed:prune) exit 1 ;;
  preview:--no-lock)
    [[ "$*" != '--no-lock snapshots --json' ]] ||
      echo '[{"tags":["mysql","mysql-server:11111111-2222-3333-4444-555555555555"],"short_id":"0a1b2c3d"},{"tags":["mysql"],"short_id":"4e5f6a7b"}]'
    ;;
esac
STUB

# Answers both questions the job asks MySQL: the server's ID, and which
# Keycloaks have used the sign-in database in the last two minutes.
cat > "$test_root/bin/mysql" <<'STUB'
#!/bin/bash
if [[ "$*" == *'@@server_uuid'* ]]; then
  case "$SCENARIO" in
    server_id_failed) echo 'fixture query error' >&2; exit 1 ;;
    server_id_missing) echo NULL ;;
    *) echo 11111111-2222-3333-4444-555555555555 ;;
  esac
  exit
fi
touch "$CASE_DIR/keycloak-check"
[[ "$*" == *'last_update > UNIX_TIMESTAMP() - 120'* ]] || printf 'crashed-33333 coord=1\n'
case "$SCENARIO" in
  keycloak_elsewhere) printf 'left-behind-22222 coord=1\n' ;;
  keycloak_stopped) ;;
  keycloaks_joined) printf 'serving-11111 coord=1\nleft-behind-22222 coord=0\n' ;;
  keycloak_led_elsewhere) printf 'serving-11111 coord=0\n' ;;
  database_silent) echo 'fixture query error' >&2; exit 1 ;;
  *) printf 'serving-11111 coord=1\n' ;;
esac
STUB

cat > "$test_root/bin/timeout" <<'STUB'
#!/bin/bash
set -eu
# Exercise a real process deadline without making the test wait five minutes.
[[ "$1" == --kill-after=30s && "$2" == 5m ]]
shift 2
exec /usr/bin/timeout --kill-after=1s 1s "$@"
STUB

cat > "$test_root/bin/sleep" <<'STUB'
#!/bin/bash
[[ "$1" == 10 ]]
STUB

cat > "$test_root/bin/curl" <<'STUB'
#!/bin/bash
set -eu
if [[ "$*" == *https://mcp.janejeon.dev/auth/realms/personal/* ]]; then
  case "$SCENARIO" in
    page_down) echo 'fixture network error' >&2; exit 7 ;;
    page_names_nobody) printf 'HTTP/2 200\r\nset-cookie: AUTH_SESSION_ID=x;Path=/;Secure\r\n\r\n' ;;
    *) printf 'HTTP/2 200\r\nset-cookie: AUTH_SESSION_ID=x.serving-11111;Path=/;Secure\r\n\r\n' ;;
  esac
  exit
fi
cat > "$CASE_DIR/heartbeat-config"
printf '%s\n' "$*" > "$CASE_DIR/curl-arguments"
touch "$CASE_DIR/heartbeat"
[[ "$SCENARIO" != heartbeat_failed ]]
STUB
chmod +x "$test_root/bin/"*

export PATH="$test_root/bin:$PATH"
export MYSQL_HOST=fixture MYSQL_ROOT_PASSWORD=fixture
export RESTIC_REPOSITORY=fixture RESTIC_PASSWORD=fixture
export B2_ACCOUNT_ID=fixture B2_ACCOUNT_KEY=fixture
export HEARTBEAT_URL='http://fixture/api/push/fixture-token?status=up'
# restic must never see this: it would limit retention to one hostname.
export RESTIC_HOST=fixture-host

fail() {
  echo "FAIL $SCENARIO: $*" >&2
  exit 1
}

server=mysql-server:11111111-2222-3333-4444-555555555555
one_history='--path /all-databases.sql --group-by paths'

run_case() {
  export SCENARIO=$1 CASE_DIR="$test_root/$1"
  mkdir -p "$CASE_DIR"
  local exit_code=0 started=$SECONDS
  unset KEYCLOAK_DATABASE KEYCLOAK_REALM_URL
  [[ "$SCENARIO" != keycloak_moved_away ]] || export KEYCLOAK_DATABASE=none
  /usr/local/bin/backup > "$CASE_DIR/output" 2>&1 || exit_code=$?

  case "$SCENARIO" in
    success|transient|stalled_once|keycloak_moved_away)
      [[ "$exit_code" -eq 0 && -f "$CASE_DIR/heartbeat" ]]
      [[ -f "$CASE_DIR/backup" && -f "$CASE_DIR/forget" ]]
      [[ -f "$CASE_DIR/prune" ]] || fail "the job reported success without pruning"
      ;;
    heartbeat_failed)
      [[ "$exit_code" -ne 0 && -f "$CASE_DIR/heartbeat" ]]
      ;;
    *)
      [[ "$exit_code" -ne 0 && ! -f "$CASE_DIR/heartbeat" ]]
      ;;
  esac

  case "$SCENARIO" in
    transient|stalled_once) [[ "$(cat "$CASE_DIR/cat")" == 2 ]] ;;
    stalled|missing)
      [[ "$(cat "$CASE_DIR/cat")" == 3 && ! -f "$CASE_DIR/backup" ]]
      ;;
    backup_failed) [[ "$(cat "$CASE_DIR/backup")" == 3 && ! -f "$CASE_DIR/forget" ]] ;;
    server_id_*) [[ ! -f "$CASE_DIR/backup" && ! -f "$CASE_DIR/forget" ]] ;;
    retention_failed) [[ "$(cat "$CASE_DIR/forget")" == 3 && ! -f "$CASE_DIR/prune" ]] ;;
    # A prune that fails is tried again, and then the job must not report success.
    prune_failed) [[ "$(cat "$CASE_DIR/prune")" == 3 ]] || fail "a failed prune was not retried" ;;
    # The other databases still need this backup. It must not push out older ones.
    keycloak_elsewhere|keycloak_stopped|keycloaks_joined|keycloak_led_elsewhere|database_silent|page_*)
      [[ "$(cat "$CASE_DIR/backup")" == 1 && ! -f "$CASE_DIR/forget" && ! -f "$CASE_DIR/prune" ]]
      grep -q 'The backup is saved, but not reported as a success' "$CASE_DIR/output"
      ;;
    keycloak_moved_away) [[ ! -f "$CASE_DIR/keycloak-check" ]] ;;
  esac

  [[ "$((SECONDS - started))" -lt 10 ]]
  # The job may run these restic commands and no others, with exactly these arguments.
  # Retention is limited to this server's own dumps, and the policy is the documented one.
  while read -r line; do
    case "$line" in
      'cat config' | prune) ;;
      "backup --stdin-from-command --stdin-filename all-databases.sql --tag mysql --tag $server -- mysqldump "*) ;;
      "forget --tag $server $one_history --keep-last 10 --keep-daily 7 --keep-weekly 5 --keep-monthly 12") ;;
      *) fail "the job ran: restic $line" ;;
    esac
  done < "$CASE_DIR/arguments"
  [[ ! -f "$CASE_DIR/restic-host-seen" ]] || fail "restic saw RESTIC_HOST"
  if [[ -f "$CASE_DIR/curl-arguments" ]]; then
    grep -q -- '--connect-timeout 10 --max-time 30' "$CASE_DIR/curl-arguments"
    ! grep -q fixture-token "$CASE_DIR/curl-arguments" || fail "the heartbeat token is on curl's command line"
  fi
  if [[ "$SCENARIO" == transient ]]; then
    grep -q 'fixture network error' "$CASE_DIR/output"
  fi
  echo "PASS $SCENARIO (exit $exit_code)"
}

# A mistyped argument must not start a real run.
export SCENARIO=bad_argument CASE_DIR="$test_root/bad_argument"
mkdir -p "$CASE_DIR"
exit_code=0
/usr/local/bin/backup --preview > "$CASE_DIR/output" 2>&1 || exit_code=$?
[[ "$exit_code" -eq 2 && ! -f "$CASE_DIR/calls" ]] || fail "exit $exit_code"
echo "PASS bad_argument (exit $exit_code)"

# The preview only reads, without taking a lock. Its dry run uses the job's own rule with
# one place fewer under every count, for the dump that the next run saves first.
export SCENARIO=preview CASE_DIR="$test_root/preview"
mkdir -p "$CASE_DIR"
exit_code=0
/usr/local/bin/backup preview > "$CASE_DIR/output" 2>&1 || exit_code=$?
[[ "$exit_code" -eq 0 ]] || fail "exit $exit_code"
expected="--no-lock snapshots
--no-lock snapshots --json
--no-lock forget --dry-run --tag $server $one_history --keep-last 9 --keep-daily 6 --keep-weekly 4 --keep-monthly 11"
[[ "$(cat "$CASE_DIR/arguments")" == "$expected" ]] || fail "it ran: $(cat "$CASE_DIR/arguments")"
grep -q '^1 of 2 snapshots have no mysql-server tag' "$CASE_DIR/output" || fail "wrong count"
[[ ! -f "$CASE_DIR/restic-host-seen" ]] || fail "restic saw RESTIC_HOST"
echo "PASS preview (exit $exit_code)"

for scenario in success transient stalled_once stalled missing backup_failed retention_failed prune_failed \
  heartbeat_failed server_id_failed server_id_missing \
  keycloak_elsewhere keycloak_stopped keycloaks_joined keycloak_led_elsewhere database_silent \
  page_down page_names_nobody keycloak_moved_away; do
  run_case "$scenario"
done
