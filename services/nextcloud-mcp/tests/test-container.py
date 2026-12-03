#!/usr/bin/env python3
"""Exercise the HTTP adapter and tool filter with fixture credentials."""

import http.server
import json
import os
import platform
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
}


class DAVFixture(http.server.BaseHTTPRequestHandler):
    queries = []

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

    def do_DELETE(self):
        self.queries.append("DELETE")
        self.send_error(405)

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
        "CALDAV_READ_ONLY=false",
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

    request(
        "initialize",
        {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "fixture", "version": "1"},
        },
        1,
    )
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
    result = request(
        "tools/call",
        {"name": "delete_event", "arguments": {"id": "fixture"}},
        7,
    )
    assert "error" in result or result.get("result", {}).get("isError"), result
    assert "DELETE" not in DAVFixture.queries
    print(
        "PASS: /ping, seven read tools, calendar, event and task reads, and delete rejection"
    )
finally:
    subprocess.run(
        ["docker", "rm", "-f", container], stdout=subprocess.DEVNULL, check=False
    )
    fixture.shutdown()
