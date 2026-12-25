#!/usr/bin/env python3
"""Exercise the HTTP adapter, tool filter and writes with fixture credentials."""

import http.server
import json
import os
import platform
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request

IMAGE = os.environ.get("NEXTCLOUD_MCP_TEST_IMAGE", "nextcloud-mcp:test")
EXPECTED = {
    "list_calendars",
    "list_events",
    "get_event",
    "search_events",
    "get_free_busy",
    "list_tasks",
    "get_task",
    "create_event",
    "update_event",
    "move_event",
    "delete_event",
    "create_task",
    "update_task",
    "complete_task",
    "delete_task",
}


class DAVFixture(http.server.BaseHTTPRequestHandler):
    queries = []
    stored = {}
    version = 0

    def etag(self):
        return f'"v{self.version}"'

    def finish_empty(self, status):
        self.send_response(status)
        if self.path in self.stored:
            self.send_header("ETag", self.etag())
        self.send_header("Content-Length", "0")
        self.end_headers()

    def reply(self, body):
        self.send_response(207)
        self.send_header("Content-Type", "application/xml")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_PROPFIND(self):
        body = b"""<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
 <d:response><d:href>/calendar/</d:href><d:propstat><d:prop>
  <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
  <d:displayname>Fixture calendar</d:displayname>
  <c:supported-calendar-component-set><c:comp name="VEVENT"/><c:comp name="VTODO"/></c:supported-calendar-component-set>
 </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>"""
        self.reply(body)

    def do_REPORT(self):
        query = self.rfile.read(int(self.headers["Content-Length"]))
        if b"VTODO" in query:
            component = "VTODO"
            props = "DUE:20261204T170000Z\r\nSUMMARY:Fixture task\r\n"
        else:
            component = "VEVENT"
            props = (
                "DTSTART:20261204T170000Z\r\nDTEND:20261204T173000Z\r\n"
                "SUMMARY:Fixture event\r\n"
            )
        self.queries.append(component)
        calendar = (
            f"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:{component}\r\n"
            f"UID:sample-{component}\r\nDTSTAMP:20261201T000000Z\r\n"
            f"{props}END:{component}\r\nEND:VCALENDAR\r\n"
        )
        self.reply(
            f"""<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
 <d:response><d:href>/calendar/sample-{component}.ics</d:href>
 <d:propstat><d:prop><d:getetag>"1"</d:getetag><c:calendar-data>{calendar}</c:calendar-data>
 </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>""".encode()
        )

    def do_GET(self):
        if self.path not in self.stored:
            self.finish_empty(404)
            return
        body = self.stored[self.path]
        self.send_response(200)
        self.send_header("Content-Type", "text/calendar; charset=utf-8")
        self.send_header("ETag", self.etag())
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_PUT(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        exists = self.path in self.stored
        # A new entry must not overwrite one, and a change must name what it read.
        guarded = (
            self.headers.get("If-Match") == self.etag()
            if exists
            else self.headers.get("If-None-Match") == "*"
        )
        if not guarded:
            self.finish_empty(412)
            return
        self.stored[self.path] = body
        DAVFixture.version += 1
        self.finish_empty(204 if exists else 201)

    def do_DELETE(self):
        self.queries.append("DELETE")
        if self.headers.get("If-Match") != self.etag():
            self.finish_empty(412)
            return
        self.stored.pop(self.path, None)
        self.finish_empty(204)

    def log_message(self, *args):
        pass


fixture = http.server.ThreadingHTTPServer(("0.0.0.0", 0), DAVFixture)
threading.Thread(target=fixture.serve_forever, daemon=True).start()
host_mapping = (
    ["--add-host", "host.docker.internal:host-gateway"]
    if platform.system() == "Linux"
    else []
)
container = subprocess.check_output(
    [
        "docker",
        "run",
        "-d",
        "--rm",
        "-p",
        "127.0.0.1::8080",
        *host_mapping,
        "-e",
        "CALDAV_USERNAME=fixture",
        "-e",
        "CALDAV_PASSWORD=fixture",
        "-e",
        f"CALDAV_URL=http://host.docker.internal:{fixture.server_port}/calendar/",
        "-e",
        "CALDAV_ALLOW_PLAINTEXT=true",
        "-e",
        "CALDAV_READ_ONLY=true",
        "-e",
        "CALDAV_ALLOW_TOOLS=*",
        "-e",
        "CALDAV_CALENDARS=",
        IMAGE,
    ],
    text=True,
).strip()
try:
    mapping = subprocess.check_output(
        ["docker", "port", container, "8080/tcp"], text=True
    ).strip()
    base = "http://127.0.0.1:" + mapping.rsplit(":", 1)[1]
    for _ in range(100):
        try:
            with urllib.request.urlopen(base + "/ping", timeout=1) as response:
                assert response.status == 200
            break
        except (OSError, urllib.error.URLError):
            time.sleep(0.1)
    else:
        raise AssertionError("proxy did not start")

    # Test both families inside the container, independent of Docker's published port.
    subprocess.run(
        [
            "docker",
            "exec",
            container,
            "node",
            "--input-type=module",
            "-e",
            "for (const h of ['127.0.0.1', '[::1]']) { "
            "const r = await fetch(`http://${h}:8080/ping`); "
            "if (!r.ok) process.exit(1); }",
        ],
        check=True,
    )
    session = None

    def request(method, params, ident):
        global session
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if session:
            headers["Mcp-Session-Id"] = session
        body = json.dumps(
            {"jsonrpc": "2.0", "id": ident, "method": method, "params": params}
        ).encode()
        with urllib.request.urlopen(
            urllib.request.Request(base + "/mcp", data=body, headers=headers),
            timeout=10,
        ) as response:
            session = response.headers.get("Mcp-Session-Id", session)
            data = response.read().decode()
            if data.startswith("event:") or data.startswith("data:"):
                data = next(
                    line[5:].strip()
                    for line in data.splitlines()
                    if line.startswith("data:")
                )
            return json.loads(data)

    def initialize(ident):
        return request(
            "initialize",
            {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "fixture", "version": "1"},
            },
            ident,
        )

    initialize(1)
    tools = request("tools/list", {}, 2)["result"]["tools"]
    assert {tool["name"] for tool in tools} == EXPECTED
    read = request("tools/call", {"name": "list_calendars", "arguments": {}}, 4)[
        "result"
    ]
    assert not read.get("isError"), read
    assert read.get("structuredContent") and read.get("content"), read
    assert "Fixture calendar" in json.dumps(read), read
    for ident, tool, field, title in (
        (5, "list_events", "events", "Fixture event"),
        (6, "list_tasks", "tasks", "Fixture task"),
    ):
        read = request(
            "tools/call",
            {
                "name": tool,
                "arguments": {
                    "from": "2026-12-03T00:00:00Z",
                    "to": "2026-12-06T00:00:00Z",
                },
            },
            ident,
        )["result"]
        assert not read.get("isError"), read
        assert read["structuredContent"][field][0]["summary"] == title, read
    assert {"VEVENT", "VTODO"} <= set(DAVFixture.queries)

    def call(ident, tool, arguments):
        return request("tools/call", {"name": tool, "arguments": arguments}, ident)

    created = call(
        7,
        "create_event",
        {
            "calendar_id": "/calendar/",
            "summary": "Written event",
            "start": "2026-12-04T09:00:00",
            "timezone": "Asia/Seoul",
        },
    )["result"]
    assert not created.get("isError"), created
    event = created["structuredContent"]["id"]
    ((path, body),) = DAVFixture.stored.items()
    assert b"SUMMARY:Written event" in body, body
    assert b"DTSTART;TZID=Asia/Seoul:20261204T090000" in body, body

    updated = call(8, "update_event", {"id": event, "summary": "Changed event"})
    assert not updated["result"].get("isError"), updated
    assert b"SUMMARY:Changed event" in DAVFixture.stored[path]

    # Deleting takes two calls. The first must change nothing and return a token.
    asked = call(9, "delete_event", {"id": event})["result"]
    assert asked.get("isError") and path in DAVFixture.stored, asked
    assert "DELETE" not in DAVFixture.queries
    token = re.search(r"confirm_token=.*?([0-9a-f]{32})", json.dumps(asked))
    assert token, asked
    # A fresh session, because the gateway opens one for every request.
    session = None
    initialize(10)
    deleted = call(11, "delete_event", {"id": event, "confirm_token": token[1]})
    assert not deleted["result"].get("isError"), deleted
    assert not DAVFixture.stored

    hidden = call(12, "respond_to_event", {"id": event, "response": "ACCEPTED"})
    assert "error" in hidden or hidden["result"].get("isError"), hidden
    print(
        f"PASS: /ping, {len(EXPECTED)} tools, calendar, event and task reads, "
        "event create, change and confirmed delete, and invitation-reply rejection"
    )
finally:
    subprocess.run(
        ["docker", "rm", "-f", container], stdout=subprocess.DEVNULL, check=False
    )
    fixture.shutdown()
