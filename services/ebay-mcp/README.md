# eBay MCP

This private Railway backend runs the official
[eBay API MCP](https://github.com/eBay/npm-public-api-mcp), pinned to package
`1.1.0`, source commit `124d5535fd5b8d8b089081e533343d2212557013`.
The public endpoint is `https://mcp.janejeon.dev/ebay`, protected by the existing
Keycloak Jane identity through agentgateway.

`my-ebay/` adds tools for Jane's own eBay account to the same server:

| Tool                         | What it does                                        |
| ---------------------------- | --------------------------------------------------- |
| `get_my_ebay_activity`       | Reads bids, Best Offers, watchlist, wins and losses |
| `add_to_ebay_watchlist`      | Watches listings                                    |
| `remove_from_ebay_watchlist` | Stops watching listings                             |
| `list_ebay_conversations`    | Lists conversations with members, or eBay notices   |
| `read_ebay_conversation`     | Reads one conversation                              |
| `send_ebay_message`          | Replies, or writes to a seller about a listing      |

They cannot place bids or offers. eBay opens its bidding API only to approved
applications.

## Credentials and scope

The two upstream tools use production application tokens for public marketplace
reads, and need two runtime secrets:

| Variable             | 1Password source                         |
| -------------------- | ---------------------------------------- |
| `EBAY_CLIENT_ID`     | `op://Self Hosting/eBay API MCP/App ID`  |
| `EBAY_CLIENT_SECRET` | `op://Self Hosting/eBay API MCP/Cert ID` |

The supplied Dev ID is not used. Production mode permits these two tools GET
operations only. Application tokens use the base
`https://api.ebay.com/oauth/api_scope` scope.

The account tools also need `EBAY_USER_REFRESH_TOKEN`, which stands for Jane's
eBay sign-in. Without it they say that no account is connected, and listing
search still works. `connect-account.mjs` creates it and saves it in Railway,
which restarts the service:

```sh
direnv exec services/ebay-mcp node services/ebay-mcp/connect-account.mjs
```

It shows the account's name and asks before saving. The buying account can be a
different one from the developer account that owns the keys.

Run it after this service is deployed, and again when a tool reports that the
sign-in expired, about every 18 months. The token exists only in Railway,
because signing in again replaces it. It carries the base scope and
`https://api.ebay.com/oauth/api_scope/commerce.message`. The user token stays
inside `my-ebay/`, so the upstream tools never act as Jane.

Resolve local references with `swarp secrets refresh`, then use
`direnv exec services/ebay-mcp <command>`. Inject Railway secrets through stdin,
never arguments or build variables. A new service waits without opening its
listener until credentials are supplied. Missing credentials require a new
deployment after variable injection. Surrounding whitespace is rejected.

For credential replacement, verify a production token grant with the saved
1Password pair, stage both variables through stdin with `--skip-deploys`, and
push a service-scoped change. After deployment, verify an actual listing read
through the official tools.

## Runtime and deployment

The pinned `mcp-proxy` adapter (`6.7.19`) holds the official stdio process and
serves Streamable HTTP on private port 8080 at `/mcp`. `/ping` checks adapter
availability. A real tool call is required to prove eBay access.

The process runs as the Node image's non-root user. Tokens stay in memory and
refresh automatically. There is no volume, token file, or public backend domain.
Leave `LOG_FILE_PATH` and `EBAY_API_DOC_URL_FILE` unset to retain the default
upstream tools without file logging. The upstream initialization version
string is `1.0.0`; the package/source pin above identifies the deployed code.

The checked build patch fixes upstream path substitution: both `{item_id}` and
`%7Bitem_id%7D` accept `urlVariables`. Without it, the documented raw form sends
a literal placeholder and eBay reports that the item does not exist.

`my-ebay-tools.patch` registers the account tools in the upstream server. Bids,
offers and the watchlist use eBay's Trading API, because eBay denies this
application its REST bidding API. Messages use the REST Message API. A message
whose delivery eBay did not confirm is reported and never sent again
automatically.

That Trading list reports 0 bids on every auction and names most sellers by
number, so each entry's bid count and seller come from its public listing, read
with the application token. Ended listings are often no longer public, and then
both are left out.

`.railway/railway.ts` owns the service and the gateway reference. Deploy through
Git push with hooks enabled. The source follows master and waits for CI.
Agentgateway strips the user's Authorization header before forwarding and uses
stateless transport so backend rollouts do not leave a cached dead session.

## Listing search and details

`query_ebay_api` discovers eBay API specifications. `call_ebay_api` invokes their
operations. When eBay's operation lookup returns HTTP 404, `call_ebay_api` uses
the prompt-based discovery endpoint and requires one specification matching the
title, operation ID, method, and full endpoint. It validates the request before
making a fresh eBay API call. eBay still enforces the application token's API
permissions. [Upstream issue](https://github.com/eBay/npm-public-api-mcp/issues/35)
and [proposed fix](https://github.com/eBay/npm-public-api-mcp/pull/36).

Discovery can return a large specification. Request a narrow operation and keep
listing result limits small.

For keyword search, call `call_ebay_api` with:

```json
{
  "url": "https://api.ebay.com/buy/browse/v1/item_summary/search",
  "method": "GET",
  "specTitle": "Browse API",
  "operationId": "search",
  "urlQueryParams": { "q": "Sony WH-1000XM5", "limit": "3" },
  "headers": { "X-EBAY-C-MARKETPLACE-ID": ["EBAY_US"] }
}
```

For details, use `/buy/browse/v1/item/{item_id}`, `operationId: "getItem"`, and
`urlVariables: {"item_id": "<returned itemId>"}` with the same method, spec title,
and marketplace header. Return the title, price value/currency, condition and
listing URL. Preserve shipping costs and auction/current-bid distinctions from
the response when comparing prices.

## Verification

Build and run before pushing:

```sh
docker build -t ebay-mcp:test services/ebay-mcp
EBAY_MCP_TEST_IMAGE=ebay-mcp:test python3 services/ebay-mcp/tests/test-container.py
```

The container suite checks placeholder encoding, startup gating, whitespace
rejection, enforced production application mode, operation lookup recovery, the
account tools and the sign-in script, without real credentials.
On October 19, 2026, the Linux AMD64 image also passed real official-tool
discovery, three listing prices and raw-placeholder details through the edited
gateway. The same session returned details after a backend restart, with the
gateway unchanged. Five invalid-token cases returned the expected 401/403, and
backend logs contained zero exact matches for the configured credentials.
Before release, also prove official-tool discovery, real listing search and
details, gateway rejection policies, and a backend restart through the same
gateway session. Verify real reads in each requested native client.

## Native clients

ChatGPT uses a private account-level plugin named `eBay cloud plugin`, with the
public URL `https://mcp.janejeon.dev/ebay`, the registered public client
`chatgpt`, and the scopes `openid` and `offline_access`. Codex loads the same
plugin from the ChatGPT account, so it needs no `ebay` entry in
`~/.codex/config.toml`. A local entry there would list every tool twice.

ChatGPT keeps its own copy of the plugin's tool list. After a change to the
tools, open the plugin in ChatGPT, choose Refresh, and start a new session.
Until then ChatGPT and Codex keep offering the previous tools. The Claude
connector has a separate copy, refreshed with Refresh tools list.

Claude uses the account-level custom connector named `eBay`, the same public
URL, Streamable HTTP, the registered public client `claude`, and a blank client
secret. Claude Code inherits this connection as `claude.ai eBay` across projects.
The tools retain Claude's default approval policy. Native clients use Jane's
existing Keycloak login. eBay application keys stay in the Railway backend.
