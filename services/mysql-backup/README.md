## Backup

Streams `mysqldump --all-databases` directly into restic (no intermediate file). Restic deduplicates at the block level, so daily full dumps only store the deltas. The repository lives in Backblaze B2.

Retention: keep-last 10, daily 7, weekly 5, monthly 12.

Retention only removes dumps tagged `mysql-server:<id>`, where `<id>` is the
MySQL server's own `@@server_uuid`. One server's dumps count as one history,
whichever container made them. Everything else in the repository stays:

- Dumps made before this rule. Nothing in them records which server made them,
  so the job never adopts them by itself.
- Another server's dumps, even with the same tag, file name and hostname.
- A previous server's dumps after a move by dump and restore. The new server has
  its own ID and starts its own history.

To see what retention would do without changing anything, run this here with the
restic environment from the Restore section:

```bash
bash backup.sh preview
```

The next run saves a dump before it cleans up, and that dump takes one place
under every rule. So the preview's dry run counts one place fewer. What it lists
is the most that the next cleanup can remove after one new dump.

A run that fails after saving its dump cleans nothing up, and Railway may run it
again. Every extra dump saved before a cleanup can remove more than the preview
listed. So run the preview again after a failed run.

To put older dumps, or a previous server's, under this server's retention, tag
them by hand. Always name the snapshots. With no snapshot ID and no filter,
`restic tag` changes every snapshot in the repository.

```bash
restic tag --add mysql-server:<id> <snapshot-id>...
```

`<id>` is on every dump the job has made since this rule, in `restic snapshots`.
Then run the preview again to see which of them the next run can remove. Until
that run, `restic tag --remove mysql-server:<id> <snapshot-id>...` takes them out
again. Tagging gives a snapshot a new ID, so look the IDs up again first.

A copy of a server's data directory keeps the same ID. Don't back up both the
original and the copy into one repository, or they remove each other's dumps.
To give the copy its own ID, delete `auto.cnf` from it before its first start.

Going back to the previous version of this job brings back its rule, which trims
old snapshots separately for each hostname.

On success, it pings Uptime Kuma's push monitor at its public address, `https://up.janejeon.dev`. If the backup fails silently, the missed ping triggers an alert.

Each restic operation has three attempts. An attempt has a five-minute deadline,
with 30 seconds to stop before it is killed, and retries start a fresh process
after ten seconds. Repository errors stay visible in the logs. An exhausted
operation exits without sending a heartbeat, freeing the next scheduled run.
Cleanup is two operations, forget and then prune, on every run. A prune that is
stopped at its deadline is then tried again, and counts as a failure if it never
finishes.
The heartbeat has a ten-second connection timeout and a 30-second total deadline.

A run that is killed while restic is working can leave a lock in the repository.
Later runs then fail with `repository is already locked` and send no heartbeat.
If it was killed during cleanup, they cannot save a dump either. The lock stays
until someone runs `restic unlock`, which removes locks older than 30 minutes.

The repository must already exist. Run `restic init` explicitly when provisioning
a new repository. The job never interprets a network or authentication error as
a request to initialize one.

## Replacing backup credentials

When replacing the Kuma push token, update the existing backup monitor and save
its URL in the existing 1Password `heartbeat url` field. Preserve Railway's
private HTTP references while changing only the token. Stage with
`--skip-deploys`, deploy through git push, and verify a real backup completion
and stored monitor receipt. A hand-written push does not prove the backup ran.

The B2 application key is shared with WhatsApp's backup. Update both consumers
from the existing 1Password item through stdin, with deployments suppressed
until the complete configuration is ready.

To replace a restic encryption key, initialize a new repository with a new
password. Changing the password on the existing repository keeps its encryption
key. Preserve the old repository location and password before updating the
active 1Password fields. Verify a real backup and a private restore from the
new repository before retiring any old data. Deploy through git push, then
check the producer's logs, stored snapshot, and the real Kuma heartbeat.

The incident record is the Craft [Railway env var breach response Index](https://docs.craft.do/editor/d/53687cd7-874b-cff7-84ed-3a082a04cb77/5f8e4e12-cd52-bc9b-0454-3368f2cb8484).

## When Keycloak's database moves

A dump succeeds on any healthy copy, including one that people no longer sign in with.
So the job reports success only if the dumped server is the one that sign-in uses. If it
isn't, or the job can't tell, it still saves the backup, for the other databases, and
deletes no older ones. Then it exits with an error. Railway may run it again, up to
three times.

So a Kuma alert for this job no longer always means that the backup failed. Read the
job's log first. If it says that the backup is saved, look at the sign-in page or at
which server Keycloak uses. Until that is fixed, every run adds backups and deletes none.

The public sign-out page names the Keycloak process that answers, in a cookie, without
anyone signing in. Each Keycloak keeps a row with its own name in its database, in
`JGROUPS_PING`. The job looks for that name in the server it just dumped. So an old
Keycloak that is still running somewhere doesn't count. The job also reports no success
if the page is down, or for up to two minutes after Keycloak crashed.

| Setting              | Default                                         | Use                                                                                    |
| -------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------- |
| `KEYCLOAK_REALM_URL` | `https://mcp.janejeon.dev/auth/realms/personal` | The realm's public address                                                             |
| `KEYCLOAK_DATABASE`  | `keycloak`                                      | The database to check. `none` turns the check off, for a server that Keycloak has left |

The check depends on these:

- Run one Keycloak per database. With more, the job never reports success.
- Leave `KC_CACHE_EMBEDDED_NODE_NAME` unset. It exists from Keycloak 26.8. If an old and a
  new Keycloak had the same fixed name, the job would report success for both databases.
- Keep `KEYCLOAK_REALM_URL` on the address people really use. The job visits it once and
  takes that answer for everyone. While an address can lead to either of two Keycloaks,
  as in the middle of a DNS change, don't trust a success.
- Keycloak 27 takes the name out of the cookie, so the job will stop reporting success
  after that upgrade. Replace this check first.

To move the database:

1. Stop Keycloak. Anything written after the copy starts would be lost. A copy made
   while it runs can also make the old and the new Keycloak join up as one.
2. Copy only its database, with `mysqldump --single-transaction --databases keycloak`,
   and create its account on the new server.
3. Lock its account on the old server with `ALTER USER ... ACCOUNT LOCK`. A Keycloak
   that is started on the old copy by mistake then refuses to start, instead of
   quietly showing old data.
4. Start Keycloak on the new server. Back that server up with a second copy of this
   job. Give it its own restic repository, and its own Kuma monitor, because a ping
   from either job would hide a failure of the other.
5. Once the second job has reported success, set `KEYCLOAK_DATABASE` to `none` on the
   first one. Until then the first job alerts every night, as it should. Its dumps still
   contain the old copy until that is dropped.

To go back, make the same move in the other direction. Keep a dump of the old copy,
load the new one over it with `--add-drop-database`, and unlock the account. Then swap the
settings: remove `KEYCLOAK_DATABASE=none` from the job of the server that Keycloak uses
again, and set it on the other one. A job that keeps `none` reports success without
checking.

Don't just point Keycloak at the old server. It starts without an error, but everything
written since the move is missing. No backup job can notice that, because people really
are using that copy again.

## Verification

Build the runtime image and run the failure-path checks inside it:

```bash
docker build -t mysql-backup-test services/mysql-backup
docker run --rm --entrypoint bash \
  -v "$PWD/services/mysql-backup/test-backup.sh:/test-backup.sh:ro" \
  mysql-backup-test /test-backup.sh
python3 services/mysql-backup/test-round-trip.py
```

The round-trip check creates a disposable MySQL server and local restic
repository. It restores fixture rows and verifies that a partial dump creates
neither a new snapshot nor a success heartbeat. It also runs the job fifteen
times against older dumps, another server's dumps and unrelated files, and
verifies that retention removes only this server's dumps and dumps tagged by hand. GitHub Actions runs both checks
on native AMD64 Linux for matching pull requests and pushes.

## Restore

```bash
cd services/mysql-backup
swarp secrets refresh
direnv allow
restic snapshots                                              # list available snapshots
restic dump <snapshot-id> /all-databases.sql | mysql -h <host> -u root -p  # restore
```
