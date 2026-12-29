# Agent Operations Guide

Operational knowledge for AI agents working on this repo. For project docs, see [README.md](README.md). For service-specific details, read the `README.md` in each service's directory under `services/`.

## Active Railway breach recovery (2026-10-24)

When continuing the October 21 security response, read Craft's
`Railway env var breach response — Index`
(`4656b19f-9bf7-b4a9-fd79-868041d04c6c`) and its Log before acting.
The ignored local `.agent-state/railway-breach-recovery.md` records the current
next step, private helper locations, pending checks, and owned test resources.
If that local checkpoint is unavailable, use the Craft record rather than
reconstructing the incident from the earlier migration notes. Update both as
work progresses. Incident evidence belongs in Craft, not service READMEs.

## Earlier MCP migration (2026-10-05)

When continuing this migration after interruption or compaction, read `.agent-state/mcp-overnight.md` and Craft migration Index `1bb694d1-0c1d-e4e0-e7f2-ab5adcc75a82` before acting. The local checkpoint has the current next step and private artifact locations; Craft owns durable decisions and evidence. Update both as work progresses.

Latest user direction overrides earlier goal wording: **NO passkeys in this run**. Make permanent `Jane` username/password work, make all intended MCPs usable in Claude, Codex, and ChatGPT, fix rollout reconnection and WhatsApp result contents, reduce Keycloak MCP memory, merge the code in this repo, and save the reusable deployment and WhatsApp-use guides. Do not hand routine setup or cleanup back to Jane. The user authorizes unsigned commits and bounded Luna grunt workers; the parent owns decisions. Never claim completion from a status check or a forced backup alone.

## Golden rules

1. **GitOps only** — all deploys via `git push`. Never use `railway redeploy`.
2. **Verify assumptions** — check docs, check logs, check live state. Don't guess.
3. **Never use `--no-verify`** when committing.
4. **Don't expose secrets** — use `direnv` (`.envrc`) for local env vars, Railway CLI for remote. Never hardcode credentials or print them in plaintext.
5. **Test before you push** — for any service with a Dockerfile, build and run it locally before pushing. Use Docker to replicate the Railway runtime exactly. Validate early, validate often, and question every assumption about what will happen in production. Enforced: the `.husky/pre-push` hook builds the image of every service the push changes and blocks the push on failure (or when the Docker daemon is down).
6. **One logical change per commit** — no mega-commits. Each commit should be one coherent unit: a rename, a dependency addition, a config change. Makes history readable and reverts surgical.

## Working rules for agents

The generic working rules — reality-first debugging, commit discipline, never
stating unverified causes, verification method — live in the shared Craft
memory, which your global instructions boot you through (`Principles/` and
`Library/Playbooks/The dashboard says it's fixed but the thing still
misbehaves`). They are deliberately not duplicated here: a copy per repo
drifts, and a lesson that lives only in one repo gets re-taught in every
other one. If you have not done the Craft boot, do it before working.

What belongs here is only what is specific to this repo:

### Incident notes go in Craft; the README points there

A service README holds what someone needs to run or change the code: what
it does, its settings, how to test it. Incident timelines, evidence,
decisions with their reasons, and open questions go in that session's Craft
Workspace note, and the README names the note. A copy here drifts from the
Craft one: on 2026-10-19 a README copy of an xfinity-outage incident needed
its own correcting PR within the hour, and Jane asked why it was in the repo
at all rather than a pointer to Craft.

### Use direnv, not ad-hoc secret reads

Once `swarp secrets refresh` has run, use `direnv exec . <command>` (or
`direnv exec services/<name>` for a service's own secrets). Do not shell out
to `op read` per command — it is slower, prompts for auth, and risks putting
secret values into command lines. The one exception is pushing a single secret
into Railway, where `op read ... | railway variable set --stdin` keeps the value
out of argv entirely (see [Secrets management](#secrets-management-swarp--1password)).

### Reality first, made concrete for Railway

The generic method is the Craft playbook above. The Railway-specific commands
for it: a deployment's ground truth is `railway environment config -e <env>
--json` (the committed config, byte for byte); `railway variable list` is
only the view. Check leading/trailing whitespace of every secret value before
any other theory — a one-space defect cost a full night on 2026-08-28.

## Railway CLI patterns

### Read state

```bash
railway service status --all --json | jq '.[] | {name, status}'
railway logs --service <name> --lines 100
railway variable list --service <name> --json | jq 'keys'  # keys only, no values
railway ssh --service <name> -- "<command>"
```

### Mutate state

```bash
railway variable set "KEY=value" --service <name>
railway variable set KEY --stdin --service <name>          # value read from stdin
railway variable set "A=1" "B=2" --skip-deploys --service <name>
railway link -e production -s <name> && railway volume add --mount-path <path>
```

Two flags on `variable set` are worth knowing for every service here:

- `--stdin` reads the value from standard input, so a secret never enters argv,
  shell history, or a process listing. Use it for anything sensitive.
- `--skip-deploys` suppresses the automatic redeploy, so you can set several
  variables and deploy once at the end instead of once per variable.

### Token scopes matter

There are two kinds of Railway token and they are not interchangeable:

| Token                   | Env var             | Works for                                      | Fails on                      |
| ----------------------- | ------------------- | ---------------------------------------------- | ----------------------------- |
| Project token           | `RAILWAY_TOKEN`     | `logs`, `variable list/set`, `deployment list` | `link`, `service link`, `ssh` |
| Account/workspace token | `RAILWAY_API_TOKEN` | all of the above, plus `whoami`                | —                             |

A project token is scoped to one project+environment, so account-level
operations return a bare `Unauthorized`. If `railway link` or `railway ssh`
fails that way, the token type is the cause — not the token's validity. Pass
`--service <name>` explicitly instead of linking.

`railway ssh` additionally needs a registered SSH key (`railway ssh keys add`).

Note that an invalid `RAILWAY_TOKEN` in the environment **overrides** a working
interactive login, so a stale `.env` can break a CLI that would otherwise work.
Use `env -u RAILWAY_TOKEN railway ...` to test that.

### Things the CLI cannot do

- Connect a service to a GitHub repo source (must use Railway dashboard)
- View build logs (dashboard only)
- Trigger a cron job manually (dashboard only)

### Railway link scope

**Prefer `cd services/<name>` and `railway service link <service-name>` before doing Railway CLI work on a service.** The repo root has no linked service — each service manages its own Railway context inside its own directory. This is ergonomic for you AND makes it clear to the user which service you're operating on.

This requires an account token (see [Token scopes matter](#token-scopes-matter)). With a project token, `link` fails with a bare `Unauthorized` — pass `--service <name>` to each command instead.

To add a volume to a service:

```bash
cd services/<name>
railway service link <service-name>
railway volume add --mount-path <path>
```

### Variable changes trigger immediate redeployment

**Setting, renaming, or deleting a Railway variable triggers an immediate rebuild and deploy.** Make sure code changes are committed and pushed (or the service is otherwise ready) BEFORE touching variables. Never change variables as a standalone step mid-implementation.

Pass `--skip-deploys` when you are setting several variables in a row, then let
the last one (or a `git push`) trigger a single deploy.

### Debugging "the variable is right but the service acts wrong"

`railway variable list` and `railway environment config -e <env> --json` are
different views: `environment config` shows the **committed configuration that
deployments actually use**, per service, including the exact bytes of every
variable. When a service behaves as if it has a different value than the
dashboard shows, diff the two before inventing theories about caching.

Also: Railway dedupes on value — re-setting a variable to its current value is
a no-op (the triggered deploy shows as SKIPPED) and will not restart anything.

The 2026-08-28 hoyolab incident that motivated this section: the "wrong" value
was never stale — the stored cookie began with a **leading space**, so the
app's non-trimming `split("; ")` parser read the first cookie's key as
`" account_mid_v2"` and disabled redemption. The bytes in `environment config`
settled in minutes what hours of redeploy theories could not. Check the actual
bytes (leading/trailing whitespace especially) before anything else.

### Secrets management (swarp + 1Password)

Secrets use 1Password references in `.env.template` files. `swarp secrets refresh` resolves them into a local `.env`. The root `.env.template` holds only `RAILWAY_API_TOKEN` (Railway CLI). Service-specific secrets (e.g. B2/restic for `mysql-backup`) live in that service's `.env.template`.

Each service directory has an `.envrc` that calls `source_up` to inherit the root env (Railway token). Services with their own secrets add `dotenv .env` after `source_up`.

`swarp secrets refresh` is all-or-nothing: if any `.env.template` references a
1Password item that does not exist, the whole run aborts and **no** service's
`.env` is written — including the root `RAILWAY_API_TOKEN`. A missing item in one
service therefore breaks the Railway CLI everywhere. Verify with
`op item list --vault "Self Hosting" --format json | jq -r '.[].title'`.

To inject secrets into Railway without exposing values:

```bash
cd services/<name>
op read "op://<vault>/<item>/<field>" | railway variable set KEY --stdin --service <service-name>
```

`--stdin` is the safe form: the value goes from 1Password to Railway without
ever appearing in argv, shell history, or a process listing. The older pattern
(`set -a && source .env && set +a`, then `railway variable set "KEY=$KEY"`)
interpolates the secret into the command line and should not be used for
secrets.

### Multi-workspace gotcha

If `railway link` fails with `--workspace required in non-interactive mode`, pass the workspace ID explicitly. Get it from `railway whoami --json`.

## Debugging workflow

0. **Read the failing component's actual state first** — exact bytes, own logs
   (see "Reality first" above). For variables: `railway environment config -e production --json`,
   and check leading/trailing whitespace before anything else.
1. **Check status**: `railway service status --all --json`
2. **Check logs**: `railway logs --service <name> --lines 100`
   - Empty logs on a cron service is normal between runs
3. **Check env vars**: `railway variable list --service <name> --json | jq 'keys'`
4. **SSH in**: `railway ssh --service <name> -- "<command>"`
5. **Check B2 backups**: `cd services/mysql-backup && swarp secrets refresh`, then `direnv exec . restic snapshots`

## MySQL 8.4 compatibility

This is the #1 source of bugs in this repo. Know these rules:

### Alpine's mysql-client is MariaDB

Alpine's `apk add mysql-client` installs MariaDB tools. MariaDB cannot authenticate against MySQL 8.4's `caching_sha2_password`. There is no workaround within Alpine — you must use the `mysql:8.4` Docker image for any container that needs to connect to MySQL.

### Correct flags for internal (no-TLS) connections

```
--ssl-mode=DISABLED --get-server-public-key
```

Both are required:

- `--ssl-mode=DISABLED` — MySQL flag (NOT `--skip-ssl`, that's MariaDB)
- `--get-server-public-key` — enables RSA key exchange for `caching_sha2_password` auth over plaintext

### mysql:8.4 image is Oracle Linux

Uses `microdnf` as package manager, not `apt-get` or `apk`.

## Docker patterns in this repo

### Build-time envsubst (mysql)

When secrets need to be baked into config files at build time:

1. Alpine stage: `apk add gettext`, runs `envsubst` on `.envsubst` templates
2. Final stage: `COPY --from=` the rendered files
3. Railway passes service variables as Docker `ARG`s during build

### Runtime envsubst (hoyolab-auto)

`hoyolab-auto` renders its config at **container start**, not build time: the
`CMD` runs `envsubst` over `config.json5.template` into `/app/config.json5`
before exec'ing the app. Only the variables named in the `envsubst` shell-format
argument are substituted — adding a new one to the template requires adding it
there too, or it is silently left as a literal `$VAR`.

Because the render happens at start-up, the value comes from the container's
runtime environment — which is exactly why a stale env snapshot on a cached
redeploy produces a correct-looking variable and a wrong-looking app.

### Runtime ENV (ghost, mysql-backup)

Railway also injects variables as runtime `ENV` into running containers. No `ARG` declarations needed in the Dockerfile for these.

### Volume permissions (hoyolab-auto pattern)

Railway volumes mount as root. If the app runs as non-root:

```dockerfile
USER root
RUN apk add --no-cache su-exec
CMD ["sh", "-c", "chown user:user /app/data && exec su-exec user <start-command>"]
```

### Static binary copy (mysql-backup pattern)

When you need a tool from one image in a different base:

```dockerfile
FROM restic/restic:0.18.1 AS tool-source
FROM mysql:8.4
COPY --from=tool-source /usr/bin/restic /usr/local/bin/restic
```

Works when the binary is statically linked (Go binaries with `CGO_ENABLED=0`). Does NOT work for dynamically linked binaries across different libcs (e.g., glibc binary → Alpine musl).

## Restic + B2

### Repository path format

`b2:bucket-name:prefix` — uses COLON separator, not slash. Slash in the bucket name position causes `bucket name contains invalid characters`.

### Key env vars

| Variable            | Purpose                |
| ------------------- | ---------------------- |
| `RESTIC_REPOSITORY` | `b2:<bucket>:<prefix>` |
| `RESTIC_PASSWORD`   | Repo encryption key    |
| `B2_ACCOUNT_ID`     | Backblaze B2 key ID    |
| `B2_ACCOUNT_KEY`    | Backblaze B2 app key   |

### Useful commands

```bash
restic snapshots                          # list snapshots
restic dump <id> /all-databases.sql       # extract a snapshot
restic forget --keep-daily 7 --prune      # apply retention
restic unlock                             # break stale locks
```

## Uptime Kuma runs at Hetzner

Since 2026-12-28 the live Kuma, at `https://up.janejeon.dev`, runs on the Hetzner
cluster with its database in a SQLite file. Its chart, settings and restore steps
are in JaneJeon/home, `terraform/clusters/hetzner/kubernetes`. Services on Railway
send their heartbeats to that public address.

The Railway service `Uptime Kuma` is stopped, not deleted. Its database is still in
MySQL as it was at the move. **Never start it while the one at Hetzner runs.**
PagerDuty knows an incident by the monitor's number, which is the same in both, so
each would close the other's incidents.

- Any change under `services/uptime-kuma/` starts it, because Railway deploys what
  is merged there. Renovate skips that folder for the same reason.
- To go back: stop the one at Hetzner, point `up.janejeon.dev` at Railway again,
  then redeploy the Railway service. It knows nothing that happened after the move.
- Kuma's check of the MySQL database itself is paused, because Hetzner can't reach
  Railway's private network. The blog uses that MySQL, so its check stands in.

Rules for its monitors:

- Push monitors (`/api/push/<token>?status=up&msg=OK&ping=`) are used for cron health monitoring — the cron pings ONLY on success, so a missed ping triggers an alert

### hoyolab-auto: three credential monitors, and what to do when one pages

The Railway service is named `Hoyolab Auto` (space, capitals), not
`hoyolab-auto` like the directory.

It pushes to **three** monitors, not one. The bot holds two independent
credentials inside a single cookie and they expire on different schedules, so an
aggregate monitor cannot say which one broke, lets one failure hide behind the
other's success, and destroys the per-concern "down since" and duration. Do not
collapse them.

| Kuma monitor                                             | Railway variable             | DOWN means                                                                |
| -------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------- |
| `Hoyolab Auto - process alive`                           | `KUMA_PUSH_URL_LIVENESS`     | the process died or the health cron stopped, whatever the credentials say |
| `Hoyolab Auto - login credential (ltoken_v2)`            | `KUMA_PUSH_URL_LTOKEN`       | daily check-in, Mimo, stamina and reminders have stopped                  |
| `Hoyolab Auto - redemption credential (cookie_token_v2)` | `KUMA_PUSH_URL_COOKIE_TOKEN` | code redemption has stopped                                               |

All three are Push monitors, as of 2026-09-01: heartbeat interval 2400s,
Retries 1, retry interval 2400s, notification `PagerDuty Alerts - Railway Stack`
(the Kuma default). Worst case to page is 80 minutes. The app's health cron runs
every 30 minutes and once at startup; liveness pings whenever that cron reaches
the end of its run, whatever the credential probes returned, which is what makes
it a real process check. Unlike the
absence-only pattern above, this cron pushes an explicit `down` with a reason.
When the probe itself fails (timeout, DNS) it pushes **nothing**, so an
instrument fault reads as one missed heartbeat rather than as a dead credential.

**Rotating the cookie** — do this when either credential monitor goes DOWN with
a reason, or when a probe you ran by hand returns a non-zero retcode. A DOWN
with no reason means the probe could not decide (timeout, DNS) and the
credential may be fine — check the monitor's last message before rotating
anything. There is no automatic path and there cannot be one. Upstream's
`crons/update-cookie` was deleted from the fork on 2026-09-01: it called an
endpoint HoYoverse retired, it wrote v1 field names redemption does not read,
and it only mutated memory that the next restart discarded. Rotation is manual,
always.

1. Capture a fresh cookie from a logged-in `act.hoyolab.com` page. **Never from
   `hsr.hoyoverse.com/gift`** — that page sets only three of the six required
   fields, and a cookie missing the `ltoken_v2` triplet crashes the bot at
   startup instead of merely breaking redemption.
2. Update the source of truth, 1Password item
   `op://Self Hosting/Hoyolab Cookie/credential`.
3. Verify BEFORE deploying: all six fields present, no leading or trailing
   whitespace, both credential classes probing `retcode 0`, and game roles
   resolving for **both** `hkrpg_global` (HSR) and `nap_global` (ZZZ). One cookie
   serves two accounts, so proving one game proves nothing about the other. The
   probe procedure is in Craft, `Systems/HoYoverse account cookies` — run it
   inside the container, never with the cookie on your own machine. The role
   check has no recorded procedure; write down what you run.
4. Push it without the value entering a command line or a file:

   ```bash
   op read "op://Self Hosting/Hoyolab Cookie/credential" | railway variable set HOYOLAB_COOKIE --stdin --service 'Hoyolab Auto'
   ```

5. Confirm the container is running the new value by decoding the token's
   issued-at field inside the container. The 1Password copy and the Railway
   variable can drift; compare them by issued-at, never by printing values.

The credential lifetime is not a schedule. Exactly one has ever been measured,
as of 2026-09-01: under four days. Do not build a calendar reminder from it —
one interval is not a period, and that is what the monitors are for.

Full API reference and probe details live in Craft,
`Systems/HoYoverse account cookies`, and `Systems/hoyolab-auto` carries the
deployment and the monitor rationale.

## PagerDuty

### Who is allowed to alert

For operational mechanism health, **a service must never page directly**. It
emits logs and pushes outcome heartbeats; Kuma and PagerDuty own health paging.
Domain Action pings (for example unfinished game chores) are a separate policy:
Rethink Notifications, JANE-241–244, routes those through Telegram Alerts.

| Layer       | Job                                                              |
| ----------- | ---------------------------------------------------------------- |
| The service | Do the work, log it, push a heartbeat carrying an outcome        |
| Uptime Kuma | Decide up, down or silence, and hold the history                 |
| PagerDuty   | Urgency, escalation, quiet hours, deferral                       |
| Telegram    | Domain Action pings and silent Receipt history; no health paging |

Telegram is **not** an operational health alert path. The earlier plan to route
mechanism failures to a second bot remains superseded on JANE-233. The Alerts
bot now carries domain Action pings; automation Receipts, including failures,
go silently to the Notifications bot. Neither replaces Kuma/PagerDuty.

### Quiet hours are a PagerDuty setting, not a service setting

Never implement a quiet window inside a service or inside Kuma. It belongs in
PagerDuty, on the service's incident urgency rule.

As of 2026-09-01 five of six services use `use_support_hours`: Railway,
Analytics Pipeline, Frontend, Calendars Service and Vultr Cluster. All are
08:00-00:00 `America/Los_Angeles`, all seven days, high urgency during, low
outside, with **Raise urgency of unacknowledged incidents to high** checked.
Home Assistant is deliberately `constant` and pages around the clock.

### The queue, and why it is a queue rather than a downgrade

Jane's requirement was that a non-urgent alert be **deferred**, not demoted,
because a demoted alert lands in an inbox she never reads.

PagerDuty cannot hold a notification until a later time. Its own docs are
explicit: support hours change how responders are notified, not whether an
incident is created. The queue is built from two settings together:

1. Outside support hours the incident is created at **low** urgency.
2. Jane has **no low-urgency notification rules at all**, so low urgency
   notifies on nothing.
3. At 08:00 the raise-urgency action promotes anything still unacknowledged, and
   her high-urgency rules fire: two push, then email at 1 min, then a phone call
   at 3 min.

So a 3am failure is silent, and pages at 08:00. If Kuma pushes `up` before then
because the failure self-healed, the incident auto-resolves and never pages at
all. That last property is intended, and it is also the reason JANE-238 exists:
nothing currently reviews incidents that resolved themselves overnight.

**Deleting the low-urgency rule is what makes this work.** Notification rules are
per user, not per service, so restoring one would put every deferred service back
to emailing at 3am.

### Verified, not assumed

PagerDuty **does** post low-urgency incidents to `#infra-railway-incidents`.
Confirmed 2026-09-01 by creating incident #123 at low urgency and reading the
channel, then resolving it. This matters: it is the only record of an overnight
failure, since nothing else notifies until 08:00. Do not assume a future change
preserves it. Re-test the same way.

### Escalation is a one-shot

Policy `PW9IXQN` has one level, a 30 minute timeout, `num_loops: 0`, and targets
Jane directly with no schedule. Both service re-trigger checkboxes are off, and
every Kuma monitor has resend `0`. An unacknowledged incident runs her contact
methods once and is never mentioned again. Left as-is on purpose, but know it.

### Free plan

Alert grouping, Event Orchestration's advanced actions, Auto-Pause and AIOps are
all gated. Anything built here has to assume the REST API and a scheduled job.

## Shell patterns

### Railway deploy wait loop

`status` is a read-only variable in zsh. Use a different name:

```bash
for i in $(seq 1 20); do
  sleep 10
  deploy_status=$(railway service status --json 2>/dev/null | jq -r '.status')
  echo "$(date +%H:%M:%S) $deploy_status"
  [ "$deploy_status" = "SUCCESS" ] && break
done
```

## Common mistakes to avoid

- Using `--skip-ssl` with real MySQL client (MariaDB-only flag)
- Using `apt-get` on `mysql:8.4` (it's Oracle Linux, use `microdnf`)
- Using `b2:bucket/path` for restic (use `b2:bucket:path`)
- Forgetting `--get-server-public-key` when `--ssl-mode=DISABLED`
- Assuming cron service logs exist between runs (they don't)
- Using `railway redeploy` instead of `git push`
- Reading Railway config files that contain auth tokens without permission
