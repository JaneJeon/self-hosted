import http.server
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import uuid

image = os.environ.get("BACKUP_TEST_IMAGE", "mysql-backup-test")
suffix = uuid.uuid4().hex[:8]
network = "codex-backup-" + suffix
database = "codex-mysql-" + suffix
fixture_password = uuid.uuid4().hex
env = dict(os.environ, MYSQL_ROOT_PASSWORD=fixture_password, MYSQL_PWD=fixture_password)
heartbeats = []


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/api/push/fixture?status=up":
            self.send_error(404)
            return
        heartbeats.append(time.time())
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def log_message(self, *args):
        pass


def run(args, **kwargs):
    result = subprocess.run(args, env=env, capture_output=True, text=True, **kwargs)
    if result.returncode:
        raise RuntimeError(result.stderr[:2000])
    return result.stdout


server = http.server.ThreadingHTTPServer(("0.0.0.0", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
network_created = False
database_created = False
try:
    run(["docker", "network", "create", network], timeout=15)
    network_created = True
    run(
        [
            "docker",
            "run",
            "--rm",
            "-d",
            "--name",
            database,
            "--network",
            network,
            "--network-alias",
            "mysql-fixture",
            "-e",
            "MYSQL_ROOT_PASSWORD",
            "-e",
            "MYSQL_ROOT_HOST=%",
            "mysql:8.4",
        ],
        timeout=30,
    )
    database_created = True
    for attempt in range(60):
        probe = subprocess.run(
            [
                "docker",
                "exec",
                "-e",
                "MYSQL_PWD",
                database,
                "mysql",
                "-u",
                "root",
                "--batch",
                "--skip-column-names",
                "-e",
                "SELECT 1;",
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        if probe.returncode == 0:
            break
        time.sleep(1)
    else:
        raise RuntimeError("Fixture MySQL did not become ready")
    sql = "".join(
        f"CREATE DATABASE {name}; CREATE TABLE {name}.fixture (id INT PRIMARY KEY, value VARCHAR(32)); "
        f"INSERT INTO {name}.fixture VALUES (1,'round-trip'); "
        for name in ["ghost_devblog", "keycloak", "uptime_kuma"]
    )
    run(
        [
            "docker",
            "exec",
            "-e",
            "MYSQL_PWD",
            database,
            "mysql",
            "-u",
            "root",
            "-e",
            sql,
        ],
        timeout=15,
    )
    print("Fixture MySQL ready", flush=True)

    with tempfile.TemporaryDirectory(prefix="codex-backup-smoke-") as root:
        common = [
            "docker",
            "run",
            "--rm",
            "--user",
            f"{os.getuid()}:{os.getgid()}",
            "--network",
            network,
            "-v",
            root + ":/repo",
            "-e",
            "RESTIC_REPOSITORY=/repo",
            "-e",
            "RESTIC_PASSWORD=fixture",
            "-e",
            "RESTIC_CACHE_DIR=/tmp/restic-cache",
            "--label",
            "codex.mysql-backup-test=" + suffix,
        ]
        if sys.platform == "linux":
            common += ["--add-host", "host.docker.internal:host-gateway"]
        restic = common + ["--entrypoint", "restic", image]
        run(restic + ["init"], timeout=30)
        backup = common + [
            "-e",
            "MYSQL_HOST=mysql-fixture",
            "-e",
            "KEYCLOAK_DATABASE=none",  # no Keycloak runs on this fixture
            "-e",
            "MYSQL_ROOT_PASSWORD",
            "-e",
            "B2_ACCOUNT_ID=fixture",
            "-e",
            "B2_ACCOUNT_KEY=fixture",
            "-e",
            f"HEARTBEAT_URL=http://host.docker.internal:{server.server_port}/api/push/fixture?status=up",
            image,
        ]
        output = run(backup, timeout=90)
        snapshots = json.loads(run(restic + ["snapshots", "--json"], timeout=30))
        assert len(snapshots) == 1 and len(heartbeats) == 1
        dump = run(restic + ["dump", "latest", "/all-databases.sql"], timeout=30)
        assert "-- Dump completed on" in dump
        run(
            [
                "docker",
                "exec",
                "-e",
                "MYSQL_PWD",
                database,
                "mysql",
                "-u",
                "root",
                "-e",
                "DROP DATABASE ghost_devblog; DROP DATABASE keycloak; DROP DATABASE uptime_kuma;",
            ],
            timeout=15,
        )
        run(
            [
                "docker",
                "exec",
                "-i",
                "-e",
                "MYSQL_PWD",
                database,
                "mysql",
                "-u",
                "root",
            ],
            input=dump,
            timeout=30,
        )
        counts = run(
            [
                "docker",
                "exec",
                "-e",
                "MYSQL_PWD",
                database,
                "mysql",
                "-u",
                "root",
                "--batch",
                "--skip-column-names",
                "-e",
                "SELECT COUNT(*) FROM ghost_devblog.fixture; SELECT COUNT(*) FROM keycloak.fixture; SELECT COUNT(*) FROM uptime_kuma.fixture;",
            ],
            timeout=15,
        ).splitlines()
        assert counts == ["1", "1", "1"]
        run(restic + ["check", "--read-data"], timeout=30)
        print(
            json.dumps(
                {
                    "image": image,
                    "snapshots": len(snapshots),
                    "heartbeat_requests": len(heartbeats),
                    "restored_fixture_row_counts": counts,
                }
            ),
            flush=True,
        )

        # A real restic backup must reject a command that fails after emitting
        # partial SQL. It must not save that stream or push success.
        failure = os.path.join(root, "failure-bin")
        os.mkdir(failure)
        with open(os.path.join(failure, "mysqldump"), "w") as f:
            f.write("#!/bin/sh\necho '-- partial fixture dump'\nexit 23\n")
        os.chmod(os.path.join(failure, "mysqldump"), 0o755)
        with open(os.path.join(failure, "sleep"), "w") as f:
            f.write("#!/bin/sh\nexit 0\n")
        os.chmod(os.path.join(failure, "sleep"), 0o755)
        failed = subprocess.run(
            backup[:-1]
            + [
                "--entrypoint",
                "bash",
                image,
                "-c",
                "export PATH=/repo/failure-bin:$PATH; exec /usr/local/bin/backup",
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        after = json.loads(run(restic + ["snapshots", "--json"], timeout=30))
        assert failed.returncode != 0 and len(after) == 1 and len(heartbeats) == 1
        print(
            json.dumps(
                {
                    "partial_dump_exit": failed.returncode,
                    "snapshots_after_failure": len(after),
                    "heartbeats_after_failure": len(heartbeats),
                }
            ),
            flush=True,
        )

    # Every docker run has a new hostname, like a container made for each run. Retention
    # must treat this server's dumps as one history and leave everything else alone:
    # older dumps with no server ID, another server's dumps and other files, even where
    # they share the tag mysql, the file name or the hostname.
    with tempfile.TemporaryDirectory(prefix="codex-backup-retention-") as repository:
        volume = [root + ":/repo", repository + ":/repo"]
        restic = [volume[1] if arg == volume[0] else arg for arg in restic]
        backup = [volume[1] if arg == volume[0] else arg for arg in backup]
        run(restic + ["init"], timeout=30)
        other_server = "mysql-server:99999999-9999-9999-9999-999999999999"
        run(
            restic[:-3]
            + ["--entrypoint", "bash", image, "-ec"]
            + [
                "for hour in $(seq 10 21); do"
                " for extra in '' '--tag " + other_server + "'; do"
                ' echo "old $hour $extra" | restic backup --stdin --stdin-filename'
                " all-databases.sql --tag mysql $extra --host old-container"
                ' --time "2026-01-20 $hour:00:00"; done;'
                " echo file $hour > /tmp/unrelated; restic backup --tag mysql"
                ' --host old-container --time "2026-01-20 $hour:30:00" /tmp/unrelated;'
                " done"
            ],
            timeout=180,
        )

        def mysql(*args, **kwargs):
            return run(
                ["docker", "exec", "-i", "-e", "MYSQL_PWD", database, "mysql"]
                + ["-u", "root", "--batch", "--skip-column-names", *args],
                timeout=30,
                **kwargs,
            )

        def listing():
            found = json.loads(run(restic + ["snapshots", "--json"], timeout=30))
            return {snapshot["short_id"]: snapshot for snapshot in found}

        def read(snapshot):
            return run(restic + ["dump", snapshot, "/all-databases.sql"], timeout=30)

        older = listing()
        this_server = "mysql-server:" + mysql("-e", "SELECT @@server_uuid;").strip()
        run_ids = []
        for number in range(1, 14):
            mysql("-e", f"UPDATE ghost_devblog.fixture SET value='run {number}';")
            output = run(backup, timeout=90)
            run_ids.append(re.search(r"snapshot (\w+) saved", output).group(1))
        now = listing()
        lost = [i for i in older if i not in now]
        assert not lost, f"retention removed {len(lost)} snapshots it does not own"
        # Thirteen runs, so that something expires even if the test crosses midnight.
        removed = [i for i in run_ids if i not in now]
        assert set(run_ids[3:]) <= set(now) and removed, "the runs are not one history"
        assert all(this_server in now[i]["tags"] for i in run_ids if i in now)

        def files():
            return sorted(
                (path, os.stat(os.path.join(path, name)).st_size, name)
                for path, _, names in os.walk(repository)
                for name in names
            )

        stored = files()
        preview = run(backup + ["backup", "preview"], timeout=60)
        assert f"24 of {len(now)} snapshots have no mysql-server tag" in preview
        assert f"Retention for {this_server}, dry run." in preview and "keep " in preview
        assert files() == stored, "the preview changed the repository"

        mysql(input=read(run_ids[3]))
        assert mysql("-e", "SELECT value FROM ghost_devblog.fixture;") == "run 4\n"
        old_dump = next(
            i for i, s in older.items() if s["paths"] == ["/all-databases.sql"]
        )
        assert read(old_dump).startswith("old ")

        # Older dumps join this server's history only when someone tags them by hand:
        # here five of the untagged dumps and one of the other server's. Tagging gives a
        # snapshot a new ID, so follow each one by its time and contents.
        def key(snapshot):
            return snapshot["time"], snapshot["tree"]

        dumps = sorted(
            (s for s in older.values() if s["paths"] == ["/all-databases.sql"]),
            key=lambda s: s["time"],
        )
        # No two of them share a time. Between snapshots with exactly the same time, restic
        # keeps a different one from run to run, so no preview could say which one goes.
        chosen = [s for s in dumps if other_server not in s["tags"]][:5]
        chosen.append([s for s in dumps if other_server in s["tags"]][5])
        chosen = {key(s) for s in chosen}
        assert len({time for time, _ in chosen}) == 6
        others = {key(s) for s in older.values()} - chosen

        def opted_in():
            return [s for s in listing().values() if key(s) in chosen]

        def tag(action):
            ids = [s["short_id"] for s in opted_in()]
            run(restic + ["tag", action, this_server] + ids, timeout=30)

        def without_server_tag():
            tags = [s["tags"] for s in listing().values()]
            return sum(not any(t.startswith("mysql-server:") for t in ts) for ts in tags)

        def preview_of_removal():
            text = run(backup + ["backup", "preview"], timeout=60)
            count = f"{without_server_tag()} of {len(listing())} snapshots have no mysql-server tag"
            assert count in text, "the preview miscounts snapshots"
            mine = text.split(f"Retention for {this_server}, dry run.")[1]
            return mine.split("Retention for")[0].partition("\nremove ")[2]

        tag("--add")
        assert all(this_server in s["tags"] for s in opted_in()) and len(opted_in()) == 6
        assert any(s["short_id"] in preview_of_removal() for s in opted_in())

        # Taking the tag off again before the next run undoes it.
        tag("--remove")
        run(backup, timeout=90)
        assert chosen | others <= {key(s) for s in listing().values()}, "the undo failed"

        tag("--add")
        before = {s["short_id"]: key(s) for s in opted_in()}
        announced = preview_of_removal()
        run(backup, timeout=90)
        left = {key(s) for s in listing().values()}
        assert others <= left, "retention removed a snapshot that nobody opted in"
        gone = {i for i, k in before.items() if k not in left}
        assert gone and len(gone) < len(before), "opting in did not join the history"
        assert all(i in announced for i in gone), "the preview did not announce a removal"
        kept = next(s for s in opted_in() if other_server not in s["tags"])
        assert read(kept["short_id"]).startswith("old ")

        run(restic + ["check", "--read-data"], timeout=60)
        print(
            json.dumps(
                {
                    "containers_run": len(run_ids) + 2,
                    "new_dumps_removed": len(removed),
                    "older_snapshots_kept": len(older),
                    "opted_in": len(before),
                    "opted_in_removed": len(gone),
                    "not_opted_in_kept": len(others),
                }
            ),
            flush=True,
        )
finally:
    server.shutdown()
    clients = subprocess.run(
        ["docker", "ps", "-aq", "--filter", "label=codex.mysql-backup-test=" + suffix],
        capture_output=True,
        text=True,
        timeout=15,
    ).stdout.split()
    if clients:
        subprocess.run(
            ["docker", "rm", "-f"] + clients, capture_output=True, timeout=15
        )
    if database_created:
        subprocess.run(
            ["docker", "rm", "-f", "-v", database], capture_output=True, timeout=15
        )
    if network_created:
        subprocess.run(
            ["docker", "network", "rm", network], capture_output=True, timeout=15
        )
