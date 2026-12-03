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

The entrypoint forces read-only mode and exposes only `list_calendars`,
`list_events`, `get_event`, `search_events`, `get_free_busy`, `list_tasks`,
and `get_task`. It removes any calendar allowlist so the upstream discovers
calendars normally. The app password can have broader access than these MCP
tools, so the tool filter is not a restriction on the credential itself.

Build and test before pushing:

```sh
docker build -t nextcloud-mcp:test services/nextcloud-mcp
python3 services/nextcloud-mcp/tests/test-container.py
```

The test uses fixture credentials and makes no requests to Nextcloud. A proxy
health check and tool discovery do not prove that the real account can read
calendars. Verify an authenticated read through agentgateway after deployment.
Use `https://mcp.janejeon.dev/nextcloud` as the OAuth endpoint in Claude,
ChatGPT, and Codex. The client signs in to the personal Keycloak realm.
