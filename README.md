# clikalia-mcp-REPLACE_ME

> MCP server for **MyService** — part of the [Clikalia MCP Hub](https://github.com/ClikaliaTech/clikalia-mcp-hub).

> **Non-technical note:** This is a template for building a _Model Context Protocol (MCP) server_ — a small service that lets Claude (or other AI assistants) interact with an external system. When you create a new MCP from this template you give Claude the ability to read and write data in your service. This README explains how the server works, how to run it locally, and how it is deployed inside Clikalia infrastructure.

---

## What this template provides

This template is designed for the most common MCP pattern at Clikalia: **wrapping an external REST API as a set of tools that Claude can call**.

| Capability | Included | Notes |
|------------|----------|-------|
| **MCP Tools** | ✅ | Actions Claude can invoke (list, create, update, delete…) |
| **HTTP transport** | ✅ | Streamable HTTP — for Kubernetes / Claude web connector |
| **stdio transport** | ✅ | For Claude Desktop and local development |
| **Inbound auth** | ✅ | `none` / `api-key` / OAuth (Microsoft Entra JWT + app-role RBAC) |
| **Outbound auth** | ✅ | OAuth2 Client Credentials for calling Entra-protected APIs |
| **Structured logging** | ✅ | JSON logs, request IDs, principal tracing |
| **MCP Resources** | ❌ | Not included — needed only if exposing raw data URIs (files, DB rows) |
| **MCP Prompts** | ❌ | Not included — needed only if exposing reusable prompt templates |

> **Non-technical note:** "Tools" are actions. "Resources" and "Prompts" are two other MCP features used in more advanced scenarios. For the vast majority of Clikalia integrations — connecting Claude to a service API — Tools are all you need.

---

## Tools

> **Non-technical note:** "Tools" are the individual actions Claude can perform using this server. Each row in the table below is one capability. When someone asks Claude to do something with your service, Claude picks the right tool and calls it automatically.

| Tool | Description |
|------|-------------|
| `list_items` | List items from MyService |

<!-- TODO: add a row per tool as you implement them -->

---

## Connecting via Claude

> **Non-technical note:** This section explains how to point Claude at your running server so it can use the tools above. There are two ways: a simple API key (for internal use) and a full login flow via Microsoft (for external users on claude.ai).

### API key (internal / simple deployments)

Add the following to your Claude configuration (`~/.claude/config.json` for Claude Code, or the MCP settings in Claude Desktop):

```json
{
  "mcpServers": {
    "my-service": {
      "url": "https://my-service-mcp.dev.clikaliaes.com/mcp",
      "headers": { "X-API-Key": "<your-api-key>" }
    }
  }
}
```

The API key is stored in Doppler under the `clikalia-mcp-<name>` project and injected into the pod at deploy time.

### OAuth / Entra (Claude web remote connector)

No configuration needed — Claude handles the OAuth flow automatically using the `/.well-known/oauth-protected-resource/mcp` endpoint advertised by this server.

Users need the **service.read** or **service.write** Entra app role assigned in the resource app registration before they can connect.

---

## Development

> **Non-technical note:** This section is for engineers who want to run the server on their own machine, make changes, and verify everything works before submitting code. You need Node.js 24+ installed.

```bash
cd service-mcp
npm install
npm run build         # compile TypeScript → dist/
npm test              # type-check + unit + integration tests
npm run lint          # static analysis
npm run dev           # run locally with live reload (localhost:3000)
```

See [CLAUDE.md](./CLAUDE.md) for the full development guide, Azure AD setup, and Doppler configuration.

---

## Architecture

> **Non-technical note:** This diagram shows how the different files relate to each other. If you are only adding a new tool you will normally only touch `toolDefinitions.ts` and `serviceClient.ts`. The rest is infrastructure that you should not need to modify.

```
server-http.ts          entry point — HTTP / Kubernetes
server-stdio.ts         entry point — stdio / Claude Desktop
src/
  mcpServer.ts          MCP server: ListTools + CallTool + RBAC enforcement
  toolDefinitions.ts    tool schemas (name, description, inputSchema)
  serviceClient.ts      calls to the external API
  permissions.ts        Entra app-role → tool mapping
  auth.ts               outbound OAuth2 Client Credentials (call Entra-protected APIs)
  httpApp.ts            Express app, CORS, health endpoints, request context
  httpAuth.ts           inbound auth: none / api-key / oauth (Entra JWT)
  httpConfig.ts         config loader from environment variables
  logger.ts             structured JSON logging
  utils.ts              AppError, requestJson, sanitizeSensitiveText, …
  types.ts              shared TypeScript interfaces
```

---

## Authentication modes

> **Non-technical note:** "Authentication" controls who is allowed to use the server. The table below lists the three options. For anything deployed inside Clikalia, `api-key` (simple) or `oauth` (full login via Microsoft) are the correct choices.

Set `AUTH_MODE` in Doppler or your ConfigMap:

| Mode | Description | Use case |
|------|-------------|----------|
| `none` | No authentication | Local dev, internal tooling only |
| `api-key` | Static key via `X-API-Key` header | K8s deployments without user login |
| `oauth` | Entra JWT bearer + app-role RBAC | Claude web remote connector |

---

## Authorization (oauth mode)

> **Non-technical note:** "Authorization" controls what an authenticated user is _allowed to do_. In oauth mode each user has one of two roles: read-only or full access. Roles are set in Azure (Entra) by an admin — no code changes needed to grant or revoke access.

Authorization is based exclusively on the **`roles` claim** in the Entra access token — no database is involved.

Roles are defined in [src/permissions.ts](service-mcp/src/permissions.ts):

| Role | Access |
|------|--------|
| `service.read` | Read-only tools |
| `service.write` | All tools (inherits read) |

To set up:
1. Open your resource app registration in Entra → **App roles** → create `service.read` and `service.write`.
2. In **Enterprise Applications** → your resource app → **Users and groups**, assign roles.
3. Deploy with `AUTH_MODE=oauth` and the variables in Doppler.

---

## Environment variables

> **Non-technical note:** These are configuration values the server reads at startup. They are never stored in code — they come from Doppler and are injected automatically when the pod starts in Kubernetes. The table below tells you what each variable does so you know what to configure in Doppler.

### All modes

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTH_MODE` | `none` | `none`, `api-key`, or `oauth` |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `3000` | HTTP port |
| `SERVER_REQUEST_TIMEOUT_MS` | `310000` | Request timeout |
| `ALLOWED_HOSTS` | _(empty)_ | Comma-separated allowed Host headers |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |

### Service client

| Variable | Required | Description |
|----------|----------|-------------|
| `SERVICE_API_KEY` | yes | API key for the external service |
| `SERVICE_BASE_URL` | no | Base URL (default: https://api.example.com) |

### AUTH_MODE=api-key

| Variable | Required | Description |
|----------|----------|-------------|
| `API_KEY` | yes | Static key expected in `X-API-Key` header |

### AUTH_MODE=oauth

| Variable | Required | Description |
|----------|----------|-------------|
| `PUBLIC_BASE_URL` | yes | Public HTTPS URL of this server |
| `OAUTH_TENANT_ID` | yes | Entra tenant ID (or `TENANT_ID`) |
| `OAUTH_RESOURCE_CLIENT_ID` | yes | Client ID of the **resource** app registration (or `CLIENT_ID`) |
| `OAUTH_CLIENT_APP_CLIENT_ID` | yes | Client ID of the **Claude OAuth client** app registration |
| `OAUTH_APP_ID_URI` | no | Default: `api://<CLIENT_ID>` |
| `OAUTH_SCOPE_NAME` | no | Default: `access_as_user` |
| `OAUTH_REQUIRED_SCOPES` | no | Default: `access_as_user` |
| `OAUTH_ALLOWED_AUDIENCES` | no | Default: clientId + appIdUri |
| `OAUTH_ALLOWED_EMAIL_DOMAINS` | no | Comma-separated (empty = allow all) |
| `OAUTH_CLAUDE_REDIRECT_URI` | no | Default: `https://claude.ai/api/mcp/auth_callback` |

> **`CLIENT_ID` vs `OAUTH_CLIENT_APP_CLIENT_ID`** — these are two different Entra app registrations. `CLIENT_ID` is the resource server (this MCP). `OAUTH_CLIENT_APP_CLIENT_ID` is the OAuth client app that Claude.ai uses to authenticate. Swapping them breaks the OAuth flow.

---

## Deployment

> **Non-technical note:** Clikalia uses a "GitOps" approach — you never run commands directly against the Kubernetes cluster. Instead, you open a pull request in the [clikalia-infra](https://github.com/ClikaliaTech/clikalia-infra) repository with a small YAML file describing your service. ArgoCD (the deployment tool) reads that file and handles the rest. See [deploy/DEPLOY.md](deploy/DEPLOY.md) for the step-by-step guide.

Deployment is handled via GitOps through `clikalia-infra`. See **[deploy/DEPLOY.md](deploy/DEPLOY.md)** for the full walkthrough.

The Kubernetes manifests under `deploy/k8s/` are kept as reference. They are not applied directly — the `helmchart-infra-application` Helm chart used by ArgoCD generates equivalent resources from the values file in `clikalia-infra`.

---

## Publishing to clikalia-mcp-hub

> **Non-technical note:** The MCP Hub is Clikalia's internal catalogue of all available MCP servers. When your server is registered there, other teams can discover it and connect Claude to it. Registration happens automatically when you push to `master` — you just need to keep `mcp-hub.json` up to date.

This server syncs automatically to [clikalia-mcp-hub](https://github.com/ClikaliaTech/clikalia-mcp-hub) via two required files:

| File | Purpose |
|------|---------|
| `mcp-hub.json` | Server metadata (name, tools, auth, URLs) |
| `.github/workflows/notify-hub.yml` | Dispatches to the hub on push to master or release |

The sync triggers when either `mcp-hub.json` changes on `master` or a new release is published. It opens a PR in `clikalia-mcp-hub` with label `auto-sync` that must be reviewed and merged.

The `MCP_HUB_DISPATCH_TOKEN` secret is configured at the org level — no manual setup needed per repo.
