#!/usr/bin/env python3
"""Run the image against a throwaway Nextcloud and use its calendar and files."""

import json
import os
import re
import secrets
import subprocess
import time
import urllib.error
import urllib.request

IMAGE = os.environ.get("NEXTCLOUD_MCP_TEST_IMAGE", "nextcloud-mcp:test")
NEXTCLOUD_IMAGE = "nextcloud:34.0.7-apache"
RUN = "nextcloud-mcp-test-" + secrets.token_hex(4)
NEXTCLOUD, MCP = RUN + "-nextcloud", RUN + "-mcp"
PASSWORD = "Fixture-" + secrets.token_hex(12)

# Deleting a calendar and changing events in bulk stay off, and so does sharing.
EXPECTED = {
    "nc_calendar_" + name
    for name in (
        "list_calendars",
        "create_event",
        "list_events",
        "get_event",
        "update_event",
        "delete_event",
        "create_meeting",
        "get_upcoming_events",
        "find_availability",
        "list_todos",
        "create_todo",
        "move_todo",
        "update_todo",
        "complete_todo",
        "delete_todo",
        "search_todos",
    )
} | {
    "nc_webdav_" + name
    for name in (
        "list_directory",
        "read_file",
        "grep_file",
        "write_file",
        "edit_file",
        "create_directory",
        "delete_resource",
        "move_resource",
        "copy_resource",
        "search_files",
        "find_by_name",
        "find_by_type",
        "list_favorites",
        "list_comments",
        "create_comment",
        "list_trash",
        "restore_from_trash",
        "list_versions",
        "read_version",
        "diff_versions",
        "restore_version",
        "set_version_label",
        "list_tags",
        "get_file_tags",
        "find_by_tag_name",
        "tag_file",
        "untag_file",
        "view_image",
        "download_file",
    )
}


def docker(*arguments, **options):
    return subprocess.run(
        ["docker", *arguments], check=True, text=True, stdout=subprocess.PIPE, **options
    ).stdout.strip()


def occ(*arguments):
    return docker("exec", "-u", "www-data", NEXTCLOUD, "php", "occ", *arguments)


def wait_for(ready, seconds, what):
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            if ready():
                return
        except (OSError, subprocess.CalledProcessError):
            pass
        time.sleep(0.5)
    raise AssertionError(f"{what} did not start")


def request(method, params):
    """Send one request in a session of its own, as the gateway does."""
    session = None
    for ident, (name, arguments) in enumerate(
        (
            (
                "initialize",
                {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {"name": "fixture", "version": "1"},
                },
            ),
            (method, params),
        )
    ):
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Origin": "https://claude.ai",
        }
        if session:
            headers["Mcp-Session-Id"] = session
        body = {"jsonrpc": "2.0", "id": ident, "method": name, "params": arguments}
        with urllib.request.urlopen(
            urllib.request.Request(
                base + "/mcp", data=json.dumps(body).encode(), headers=headers
            ),
            timeout=30,
        ) as response:
            session = response.headers.get("Mcp-Session-Id")
            data = response.read().decode()
    lines = [line[5:] for line in data.splitlines() if line.startswith("data:")]
    return json.loads(lines[-1] if lines else data)["result"]


def call(tool, **arguments):
    result = request("tools/call", {"name": tool, "arguments": arguments})
    text = result["content"][0]["text"] if result["content"] else "{}"
    assert not result.get("isError"), (tool, text)
    return json.loads(text)


def refused(tool, **arguments):
    result = request("tools/call", {"name": tool, "arguments": arguments})
    assert result.get("isError"), (tool, result)
    return result["content"][0]["text"]


def check_calendar():
    calendars = json.dumps(call("nc_calendar_list_calendars"))
    assert '"personal"' in calendars and '"tasks"' in calendars, calendars
    personal = {"calendar_name": "personal"}
    created = call(
        "nc_calendar_create_event",
        title="Written event",
        description="Kept",
        start_datetime="2027-01-04T10:00:00",
        end_datetime="2027-01-04T11:00:00",
        timezone="Asia/Seoul",
        **personal,
    )
    event = {"event_uid": created["uid"], **personal}
    call("nc_calendar_update_event", title="Changed event", **event)
    stale = refused("nc_calendar_update_event", title="x", etag='"old"', **event)
    assert "changed since" in stale, stale
    read = json.dumps(call("nc_calendar_get_event", **event))
    for expected in ("Changed event", "Kept", "2027-01-04T10:00:00+09:00"):
        assert expected in read, read
    call("nc_calendar_delete_event", **event)
    refused("nc_calendar_get_event", **event)

    todo = call("nc_calendar_create_todo", calendar_name="tasks", summary="Task")
    task = {"calendar_name": "tasks", "todo_uid": todo["uid"]}
    call("nc_calendar_complete_todo", **task)
    todos = json.dumps(call("nc_calendar_list_todos", calendar_name="tasks"))
    assert "COMPLETED" in todos, todos
    call("nc_calendar_delete_todo", **task)


def check_files():
    call("nc_webdav_create_directory", path="Fixture")
    note = {"path": "Fixture/메모.md"}
    first = call("nc_webdav_write_file", content="one\ntwo\n", **note)["etag"]
    # Neither a new file nor a stale change may replace what is there.
    refused("nc_webdav_write_file", content="clobbered", **note)
    # Nextcloud keeps one version per second.
    time.sleep(1.1)
    edit = {"edits": [{"old_string": "two", "new_string": "three"}]}
    call("nc_webdav_edit_file", if_match=first, **edit, **note)
    refused("nc_webdav_write_file", content="stale", if_match=first, **note)
    assert call("nc_webdav_read_file", **note)["content"] == "one\nthree\n"

    versions = call("nc_webdav_list_versions", **note)["versions"]
    old = next(item for item in versions if not item["is_current"])
    call("nc_webdav_restore_version", version_id=old["version_id"], **note)
    assert call("nc_webdav_read_file", **note)["content"] == "one\ntwo\n"

    moved = {"path": "Fixture/moved.md"}
    call(
        "nc_webdav_move_resource",
        source_path=note["path"],
        destination_path=moved["path"],
    )
    call("nc_webdav_delete_resource", **moved)
    refused("nc_webdav_read_file", **moved)
    trash = call("nc_webdav_list_trash")["items"]
    entry = next(x for x in trash if x["original_location"] == moved["path"])
    call("nc_webdav_restore_from_trash", entry_id=entry["id"])
    assert call("nc_webdav_read_file", **moved)["content"] == "one\ntwo\n"

    # A file that a move replaces must be recoverable.
    call("nc_webdav_write_file", path="Fixture/new.md", content="new")
    replace = {
        "source_path": "Fixture/new.md",
        "destination_path": moved["path"],
    }
    assert not call("nc_webdav_move_resource", **replace)["success"]
    assert call("nc_webdav_move_resource", overwrite=True, **replace)["success"]
    trash = call("nc_webdav_list_trash")["items"]
    assert any(x["original_location"] == moved["path"] for x in trash), trash

    pdf = call("nc_webdav_read_file", path="Reasons to use Nextcloud.pdf")
    assert "Nextcloud" in pdf["content"] and pdf["parsed"], pdf["parse_status"]


try:
    docker("network", "create", RUN)
    docker(
        *("run", "-d", "--name", NEXTCLOUD, "--network", RUN),
        *("-e", "SQLITE_DATABASE=nextcloud", "-e", "NEXTCLOUD_ADMIN_USER=fixture"),
        *(
            "-e",
            "NEXTCLOUD_ADMIN_PASSWORD",
            "-e",
            f"NEXTCLOUD_TRUSTED_DOMAINS={NEXTCLOUD}",
        ),
        NEXTCLOUD_IMAGE,
        env={**os.environ, "NEXTCLOUD_ADMIN_PASSWORD": PASSWORD},
    )
    wait_for(lambda: "installed: true" in occ("status"), 180, "Nextcloud")
    status = "curl -sf http://localhost/status.php"
    wait_for(lambda: docker("exec", NEXTCLOUD, *status.split()), 60, "Nextcloud's web")
    occ("dav:create-calendar", "fixture", "tasks")
    docker(
        *("run", "-d", "--name", MCP, "--network", RUN, "-p", "127.0.0.1::8080"),
        *("-e", "CALDAV_USERNAME=fixture", "-e", "CALDAV_PASSWORD"),
        *("-e", f"NEXTCLOUD_HOST=http://{NEXTCLOUD}"),
        IMAGE,
        env={**os.environ, "CALDAV_PASSWORD": PASSWORD},
    )
    base = "http://" + docker("port", MCP, "8080/tcp").splitlines()[0]
    wait_for(
        lambda: urllib.request.urlopen(base + "/health/live", timeout=2).status == 200,
        60,
        "the MCP server",
    )
    # Railway reaches the container over IPv4 or IPv6. Some test hosts lack IPv6.
    docker(
        *("exec", MCP, "python", "-c"),
        "import os, urllib.request as r\n"
        "ipv6 = os.path.exists('/proc/net/if_inet6')\n"
        "for h in ['127.0.0.1'] + ['[::1]'] * ipv6: r.urlopen(f'http://{h}:8080/health/live', timeout=5)",
    )

    tools = {tool["name"] for tool in request("tools/list", {})["tools"]}
    assert tools == EXPECTED, tools ^ EXPECTED
    for hidden in ("nc_calendar_bulk_operations", "nc_share_create"):
        assert re.search("unknown tool", refused(hidden), re.I)
    check_calendar()
    check_files()
    print(f"PASS: health check, {len(EXPECTED)} tools, calendar, tasks and files")
except BaseException:
    subprocess.run(["docker", "logs", "--tail", "40", MCP], check=False)
    raise
finally:
    subprocess.run(
        ["docker", "rm", "-fv", MCP, NEXTCLOUD],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    subprocess.run(
        ["docker", "network", "rm", RUN],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
