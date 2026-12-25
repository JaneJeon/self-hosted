# Nextcloud MCP

This private backend runs
[nextcloud-mcp-server](https://github.com/cbcoutinho/nextcloud-mcp-server) with
its calendar and files tools. It serves Streamable HTTP on port 8080 at `/mcp`;
`/health/live` checks the process. Restrict the backend to private networking and
use agentgateway for client authentication.

Set `CALDAV_USERNAME` and `CALDAV_PASSWORD` at runtime. The password is a
Nextcloud app password, used for both calendars and files. The names come from the
calendar-only server that ran here before. `NEXTCLOUD_HOST` defaults to
`https://nextcloud.janejeon.com`. Do not put credentials in build arguments,
Git, command lines, or logs. A missing credential leaves the backend waiting;
after injection, deploy through Git. Leading or trailing whitespace is rejected.
The production password is stored at
`op://Self Hosting/NextCloud MCP App Token/password`. Stage it via
`railway variable set CALDAV_PASSWORD --stdin --skip-deploys --service 'Nextcloud MCP'`
before pushing the gateway route.

## What clients can do

The entrypoint enables two of the server's apps, `calendar` and `webdav`. Clients
can read and change events, tasks and files. The server's other apps stay off,
including `sharing`, so clients cannot create share links. Two calendar tools are
also off: `nc_calendar_manage_calendar` can delete a whole calendar, and
`nc_calendar_bulk_operations` changes or deletes every event that matches a
filter. Moving an event to another calendar was only possible through the second
one, so clients have to create it there and delete the original.

- Writing a new file never replaces an existing one, and rewriting a file needs the
  ETag from reading it. A client can still overwrite on purpose, with `if_match='*'`
  or with `overwrite` when it moves or copies.
- Deleting takes one call, asks for no confirmation, and works on whole folders.
- Nextcloud keeps deleted and overwritten files in its trash, and earlier contents
  as versions. Clients can list and restore both. Nextcloud removes old ones by its
  own rules.
- Nextcloud emails the attendees of an event. The gateway refuses calls that set
  `attendees`, so that text in a file or an event cannot trick a client into sending
  something out this way. Changing or deleting an event that already has attendees
  can still email them.
- The gateway refuses requests over about 2 MB, so larger files cannot be written.
- An event created without `timezone` belongs to no time zone. A task's time without
  an offset is read as UTC. New events get a reminder 15 minutes before unless the
  call says otherwise.

The app password can have broader access than these MCP tools, so the tool list is
not a restriction on the credential itself.

## Change and test

`requirements.txt` pins every package with its hash. To upgrade, change the
version in `requirements.in` and run the command at the top of
`requirements.txt`. The server releases often, sometimes daily.

```sh
docker build -t nextcloud-mcp:test services/nextcloud-mcp
python3 services/nextcloud-mcp/tests/test-container.py
```

The test starts a throwaway Nextcloud and makes no requests to the real one. After
deployment, verify a read, and a create, change and delete of a test event and a
test file, through agentgateway. Clients keep the tool list they fetched earlier,
so refresh the connector after changing the tools.
Use `https://mcp.janejeon.dev/nextcloud` as the OAuth endpoint in Claude,
ChatGPT, and Codex. The client signs in to the personal Keycloak realm.
