# Nextcloud calendar MCP

This private backend runs [caldav-mcp](https://github.com/ni-c/caldav-mcp)
version `0.2.1` behind `mcp-proxy` version `6.7.19`. The proxy serves
Streamable HTTP on port 8080 at `/mcp`; `/ping` checks the proxy. Restrict the
backend to private networking and use agentgateway for client authentication.

Set `CALDAV_USERNAME` and `CALDAV_PASSWORD` at runtime. The password is a
Nextcloud app password. `CALDAV_URL` defaults to
`https://nextcloud.janejeon.com`. Do not put credentials in build arguments,
Git, command lines, or logs. A missing credential leaves the backend waiting;
after injection, deploy through Git. Leading or trailing whitespace is rejected.
The production password is stored at
`op://Self Hosting/NextCloud MCP App Token/password`. Stage it via
`railway variable set CALDAV_PASSWORD --stdin --skip-deploys --service 'Nextcloud MCP'`
before pushing the gateway route.

Clients can read and write events and tasks. The entrypoint fixes the tool list:

- Reads: `list_calendars`, `list_events`, `get_event`, `search_events`,
  `get_free_busy`, `list_tasks`, `get_task`.
- Writes: `create_event`, `update_event`, `move_event`, `delete_event`,
  `create_task`, `update_task`, `complete_task`, `delete_task`.

`respond_to_event` stays off because it can email the organizer. Journal tools
stay off because no calendar here holds journal entries. The server has no tool
for creating or deleting a calendar.

`delete_event`, `delete_task`, `move_event`, and an `update_event` that covers a
whole repeating series take two calls. The first changes nothing and returns a
`confirm_token` to repeat the call with. This catches a mistaken call. It does not
prove that a person approved, because the client can send the token by itself. The
token lives in this process's memory, so keep the service at one replica.

Times without an offset are read as UTC unless the call passes `timezone`.

The entrypoint removes any calendar allowlist, so the upstream discovers calendars
normally and every calendar the account can write to is writable. The app password
can have broader access than these MCP tools, so the tool filter is not a
restriction on the credential itself.

Build and test before pushing:

```sh
docker build -t nextcloud-mcp:test services/nextcloud-mcp
python3 services/nextcloud-mcp/tests/test-container.py
```

The test uses fixture credentials and makes no requests to Nextcloud. A proxy
health check and tool discovery do not prove that the real account can read
calendars. After deployment, verify an authenticated read and a create, change and
delete of a test event through agentgateway. Clients keep the tool list they
fetched earlier, so refresh the connector after changing the tools.
Use `https://mcp.janejeon.dev/nextcloud` as the OAuth endpoint in Claude,
ChatGPT, and Codex. The client signs in to the personal Keycloak realm.
