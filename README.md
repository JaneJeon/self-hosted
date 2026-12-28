[![Node CI](https://github.com/JaneJeon/self-hosted/actions/workflows/node.yml/badge.svg)](https://github.com/JaneJeon/self-hosted/actions/workflows/node.yml)
[![Secrets Scan](https://github.com/JaneJeon/self-hosted/actions/workflows/secrets.yml/badge.svg)](https://github.com/JaneJeon/self-hosted/actions/workflows/secrets.yml)

Self-hosted infrastructure on [Railway](https://railway.com), deployed via GitOps.

## Architecture

All services run on Railway in a single project. Each service has its own directory under `services/`. Existing services use `railway.json`; the messaging, eBay, gateway, identity services and private admin router use the `mcp` partial in `.railway/railway.ts`. See each service's directory for service-specific details.

### Services

| Service          | Image Base                         | Purpose                           | Schedule        |
| ---------------- | ---------------------------------- | --------------------------------- | --------------- |
| **mysql**        | `mysql:8.4`                        | Shared MySQL database             | Persistent      |
| **ghost**        | `ghost`                            | Blog (janejeon.blog)              | Persistent      |
| **uptime-kuma**  | `louislam/uptime-kuma:2-slim`      | Monitoring & status page          | Persistent      |
| **hoyolab-auto** | `ghcr.io/torikushiii/hoyolab-auto` | HoYoLab daily check-in            | Persistent      |
| **mysql-backup** | `mysql:8.4` + restic               | Incremental MySQL backups to B2   | Cron (3 AM UTC) |
| **Tailscale**    | `tailscale`                        | VPN subnet router                 | Persistent      |
| **telegram-mcp** | Python + Node                      | Private Telegram MCP backend      | Persistent      |
| **whatsapp-mcp** | Go + restic                        | Private WhatsApp MCP and backup   | Persistent      |
| **agentgateway** | `agentgateway:v1.5.0`              | Authenticated MCP entry point     | Persistent      |
| **keycloak**     | `keycloak:26.7.4`                  | OAuth identity provider           | Persistent      |
| **keycloak-mcp** | Keycloak MCP 0.4.0                 | Restricted identity inspection    | Persistent      |
| **ebay-mcp**     | Official eBay API MCP 1.1.0        | eBay listing search + own account | Persistent      |

[`images/github-runner`](images/github-runner/Dockerfile) isn't a service. It is what jobs on Jane's own GitHub runners start in. The [home](https://github.com/JaneJeon/home) repository runs them on her cluster.

### How services connect

```
ghost ──────────┐
uptime-kuma ────┤──▶ mysql (mysql.railway.internal:3306)
mysql-backup ───┘
                          │
mysql-backup ─────────────┼──▶ B2 (restic repo)
                          │
mysql-backup ─────────────┼──▶ uptime-kuma (push heartbeat on success)

Codex, Claude ──▶ agentgateway ──▶ telegram-mcp
                              ├──▶ whatsapp-mcp ──▶ B2 and uptime-kuma
                              ├──▶ keycloak-mcp ──▶ keycloak
                              ├──▶ ebay-mcp ──▶ eBay public APIs
                              └──▶ keycloak ──▶ mysql
```

Inter-service communication is over Railway's private network (`*.railway.internal`), except the push heartbeats: they go to Uptime Kuma's public address, `https://up.janejeon.dev`.

Native clients authenticate through Keycloak at `mcp.janejeon.dev/auth` and use
`/telegram`, `/whatsapp`, `/keycloak`, or `/ebay` on the gateway. Permanent Jane
username/password authentication serves the native clients. The Mac messaging
launchers are disabled; preserve their data for rollback.

## Deployment

All deploys go through `git push`. Existing services use `railway.json` watch patterns. The new MCP services are represented by the named `mcp` partial in `.railway/railway.ts`, which leaves the existing services outside its ownership.

### Environment variables

Railway injects service variables at both build time (as Docker `ARG`s) and runtime (as `ENV`):

- **Build-time ARGs**: Used by `mysql` and `hoyolab-auto` for `envsubst` template rendering during `docker build`
- **Runtime ENV**: Used by `ghost`, `uptime-kuma`, `mysql-backup` at container start

## Local Development

### Prerequisites

- [nvm](https://nvm.sh) — `nvm use && npm install` (installs git hooks)
- [direnv](https://direnv.net/) — loads `.envrc` secrets automatically; service directories inherit `RAILWAY_API_TOKEN` from the root `.envrc` via `source_up`
- [Gitleaks](https://github.com/gitleaks/gitleaks) — `brew install gitleaks` (pre-commit secrets scan)
