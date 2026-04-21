# AI Instructions — Creating a new MCP from this template

This document is addressed to an AI assistant (Claude or equivalent) that has been asked to implement a new MCP server by cloning or copying this template. Read it in full before touching any code.

---

## What this template already provides (do NOT rewrite)

The following files are production-ready and must not be rewritten unless there is a concrete bug to fix:

| File | What it does |
|------|-------------|
| `server-http.ts` | HTTP entry point with graceful shutdown |
| `server-stdio.ts` | stdio entry point for Claude Desktop |
| `src/logger.ts` | Structured JSON logging with secret redaction |
| `src/utils.ts` | `AppError`, `requestJson`, `jsonToolResult`, `errorToolResult`, `sanitizeSensitiveText` |
| `src/types.ts` | Shared TypeScript interfaces used across the server |
| `src/auth.ts` | Outbound OAuth2 Client Credentials token provider (call Entra-protected APIs) |
| `src/httpApp.ts` | Express app, CORS for Claude.ai, host-header guard, health endpoints |
| `src/httpAuth.ts` | Inbound auth: `none` / `api-key` / `oauth` (Entra JWT + RBAC) |
| `src/httpConfig.ts` | Environment config loader for all three auth modes |
| `src/mcpServer.ts` | MCP server scaffold: ListTools (filtered by role) + CallTool (RBAC enforced) |
| `deploy/k8s/` | Kubernetes manifests (reference only — deployed via clikalia-infra, see deploy/DEPLOY.md) |
| `Dockerfile` | Multi-stage Docker build (TypeScript compile → production image) |
| `.github/workflows/ci.yml` | CI pipeline (lint, type-check, tests, Docker build) |
| `.github/workflows/release-please.yml` | Auto-creates release PRs from conventional commits |
| `.github/workflows/cicd-rc.yml` | Builds release-candidate Docker image on every push to master |
| `.github/workflows/cicd-pro.yml` | Builds production Docker image when a version tag is pushed |
| `.github/workflows/notify-hub.yml` | Notifies the MCP Hub after a successful RC build or release |

---

## Files you MUST edit for every new MCP

### 1. `service-mcp/src/toolDefinitions.ts`

Define your MCP's tools. Each entry needs:
- `name` — snake_case, used as the function name Claude calls
- `description` — one sentence, tells Claude what the tool does and when to use it
- `inputSchema` — JSON Schema object describing the arguments
- `annotations` — `readOnlyHint: true` for read-only tools, `destructiveHint: true` for write tools

```ts
export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "get_widget",
    description: "Retrieve a single widget by ID.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["widgetId"],
      properties: {
        widgetId: { type: "integer", description: "Numeric widget ID." },
      },
    },
  },
  {
    name: "delete_widget",
    description: "Permanently delete a widget. Use only when explicitly asked.",
    annotations: { destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: "object",
      required: ["widgetId"],
      properties: {
        widgetId: { type: "integer" },
      },
    },
  },
];
```

Update `MCP_SERVER_INFO.name` to match the actual service name.

---

### 2. `service-mcp/src/serviceClient.ts`

Rename this file to `<yourService>Client.ts` and update the import in `mcpServer.ts`.

Implement one async method per tool. Use `requestJson` from `utils.ts` for all HTTP calls — it handles timeouts, error parsing, and secret redaction automatically.

```ts
import { requireEnv, requestJson } from "./utils.js";

export interface WidgetClient {
  getWidget(args: { widgetId: number }): Promise<unknown>;
  deleteWidget(args: { widgetId: number }): Promise<unknown>;
}

export function createWidgetClientFromEnv(
  { env = process.env as Record<string, string | undefined> }: { env?: Record<string, string | undefined> } = {},
): WidgetClient {
  const apiKey  = requireEnv(env, "WIDGET_API_KEY");
  const baseUrl = (env["WIDGET_BASE_URL"] ?? "https://api.widgets.example.com").replace(/\/$/, "");
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };

  return {
    async getWidget({ widgetId }) {
      const { data } = await requestJson({ url: `${baseUrl}/widgets/${widgetId}`, headers, serviceLabel: "Widget API" });
      return data;
    },
    async deleteWidget({ widgetId }) {
      await requestJson({ url: `${baseUrl}/widgets/${widgetId}`, method: "DELETE", headers, serviceLabel: "Widget API" });
      return { deleted: true, widgetId };
    },
  };
}
```

**If the external API is Entra-protected** (Graph, Defender, custom Azure API), use `auth.ts` instead of a static key:

```ts
import { createTokenProviderFromEnv } from "./auth.js";

export function createWidgetClientFromEnv({ env = process.env as Record<string, string | undefined> } = {}) {
  const tokens  = createTokenProviderFromEnv(env);
  const baseUrl = (env["WIDGET_BASE_URL"] ?? "https://api.widgets.example.com").replace(/\/$/, "");

  return {
    async getWidget({ widgetId }: { widgetId: number }) {
      const token = await tokens.getToken("https://api.widgets.example.com/.default");
      const { data } = await requestJson({ url: `${baseUrl}/widgets/${widgetId}`, headers: { Authorization: `Bearer ${token}` }, serviceLabel: "Widget API" });
      return data;
    },
  };
}
```

---

### 3. `service-mcp/src/mcpServer.ts`

Update the import path if you renamed `serviceClient.ts`, then add one entry to `createToolHandlers` per tool:

```ts
import { createWidgetClientFromEnv } from "./widgetClient.js";

function createToolHandlers(client: ReturnType<typeof createWidgetClientFromEnv>): ToolHandlers {
  return {
    get_widget:    (args) => client.getWidget(args as { widgetId: number }),
    delete_widget: (args) => client.deleteWidget(args as { widgetId: number }),
  };
}
```

Do **not** touch the `ListToolsRequestSchema` or `CallToolRequestSchema` handlers — RBAC and identity propagation are already wired up.

---

### 4. `service-mcp/src/permissions.ts`

Only needed when `AUTH_MODE=oauth`. Declare your Entra app roles and map them to tools:

```ts
export const ROLES = {
  READ:  "widget.read",
  WRITE: "widget.write",
} as const;

const READ_TOOLS = new Set<string>(["get_widget", "list_widgets"]);
const WRITE_TOOLS = new Set<string>(["delete_widget", "create_widget"]);
```

Rules:
- Any tool in `READ_TOOLS` is accessible to both `widget.read` and `widget.write`.
- Any tool in `WRITE_TOOLS` is accessible only to `widget.write`.
- Any tool listed in neither set is **denied by default** regardless of role.
- Do not change the `hasPermission`, `requiredRoleFor`, or `getValidRoles` function signatures.

---

### 5. `mcp-hub.json`

Fill in all `TODO` fields. The `tools` array must match the `name` values in `toolDefinitions.ts`. The `auth.type` should be `oauth` when using Entra, or `api-key` for static-key deployments.

---

### 6. Rename placeholders

Search the entire repo for these strings and replace them with your actual service name:

| Placeholder | Replace with |
|-------------|-------------|
| `my-service` | e.g. `widget-service` |
| `my-service-mcp` | e.g. `widget-service-mcp` |
| `MyService` | e.g. `Widget Service` |
| `REPLACE_ME` | actual service name |
| `service.read` / `service.write` | your Entra role values |
| `SERVICE_API_KEY` / `SERVICE_BASE_URL` | your actual env var names |

Files to check:
- `service-mcp/package.json` — `name`, `description`
- `service-mcp/src/toolDefinitions.ts` — `MCP_SERVER_INFO.name`
- `service-mcp/src/serviceClient.ts` — filename, env var names
- `service-mcp/src/permissions.ts` — `ROLES` values, tool sets
- `.github/workflows/cicd-rc.yml` — filename, workflow `name:`, `VERSION_PREFIX`, image tag
- `.github/workflows/cicd-pro.yml` — filename, workflow `name:`, tag filter, image tags
- `.github/workflows/notify-hub.yml` — `workflows:` array must match the new `name:` in `cicd-rc.yml`; also update the version strip prefix in the Get version step
- `release-please-config.json` — `package-name`
- `.release-please-manifest.json` — key name
- `mcp-hub.json` — all fields
- `README.md` — service name, tools table

---

## Files you may optionally edit

### `service-mcp/src/utils.ts`

Add domain-specific validation helpers at the bottom. Do **not** modify `AppError`, `requestJson`, `jsonToolResult`, `errorToolResult`, or `sanitizeSensitiveText`.

### `service-mcp/src/types.ts`

Add domain-specific interfaces at the bottom. Do **not** modify the existing interfaces (`HttpConfig`, `OAuthConfig`, `Identity`, `AuthInfo`, etc.).

### `deploy/k8s/base/configmap.yaml`

Add service-specific non-secret env vars. These will be overridden by Doppler at runtime.

---

## Deployment via clikalia-infra (GitOps)

Clikalia uses a pure GitOps model. **Do not use `kubectl apply` directly.** Instead:

1. Build the Docker image via CI (push to `master` triggers `cicd-rc.yml` automatically).
2. Create a values file in [ClikaliaTech/clikalia-infra](https://github.com/ClikaliaTech/clikalia-infra) at:
   `esp/env/dev/helm/es/applications/<your-service>-mcp.yaml`
3. Configure Doppler secrets for the `clikalia-mcp-<name>/dev` project.
4. Open a PR in `clikalia-infra` — ArgoCD deploys within ~3 minutes of merge.

See **[deploy/DEPLOY.md](deploy/DEPLOY.md)** for the complete step-by-step guide including the values file format, Doppler setup, and optional RBAC configuration.

---

## Tests you must add

### Unit tests — `service-mcp/tests/serviceClient.test.mjs`

The template has stub tests. Replace them with real coverage:

```js
describe("getWidget", () => {
  it("returns the widget when the API responds 200", async () => {
    globalThis.fetch = makeFetch({ id: 1, name: "Sprocket" });
    const client = createServiceClientFromEnv({ env: TEST_ENV });
    const result = await client.getWidget({ widgetId: 1 });
    assert.equal(result.id, 1);
  });

  it("throws when the API returns 404", async () => {
    globalThis.fetch = makeFetch({ message: "not found" }, 404);
    const client = createServiceClientFromEnv({ env: TEST_ENV });
    await assert.rejects(() => client.getWidget({ widgetId: 999 }), /HTTP 404/);
  });
});
```

Tests run via `node --import tsx/esm` so TypeScript source files are resolved automatically. No build step needed for testing.

### Integration tests — `service-mcp/tests/http-smoke.test.mjs`

The file already exists with 7 infrastructure tests covering auth/CORS/health. Add service-specific tests at the end.

---

## Auth mode decision tree

```
Is the MCP exposed to Claude web (remote connector)?
  YES → AUTH_MODE=oauth
        Set up Entra resource app with app roles.
        Map roles in permissions.ts.

  NO — Is it deployed in K8s behind an ingress with a fixed consumer?
    YES → AUTH_MODE=api-key
          Generate a strong random key. Store in Doppler.

    NO — Is it only used locally / in a controlled environment?
      YES → AUTH_MODE=none
```

---

## Common mistakes to avoid

1. **Do not rewrite `httpApp.ts`, `httpAuth.ts`, or `httpConfig.ts`** unless you have a specific bug.
2. **Do not add PostgreSQL or any other database**. Authorization is stateless — roles come from the token.
3. **Do not add a `role` field to identity objects**. The field is `roles` (array).
4. **Do not put secrets in `configmap.yaml`**. Non-secret vars go in ConfigMap; secrets go in Doppler.
5. **Do not skip the `serviceLabel` parameter** in `requestJson` calls.
6. **Tool names must be snake_case** and match exactly between `toolDefinitions.ts`, `mcpServer.ts`, `permissions.ts`, and `mcp-hub.json`.
7. **Run `npm test` and `npm run lint` before considering the implementation complete.**
8. **Do not use `kubectl apply` directly.** All deployments go through clikalia-infra GitOps.

---

## GitHub Actions workflows

### What each workflow does

```
push to master
  ├── ci.yml            type-check → lint → tests → Docker build
  ├── cicd-rc.yml       build RC image → push to Artifact Registry with rc tag
  ├── release-please.yml maintain release PR (bumps version + CHANGELOG)
  └── notify-hub.yml    triggers after cicd-rc.yml succeeds → dispatch to mcp-hub repo

merge of release PR → tag pushed (e.g. my-service-mcp-v1.2.0)
  ├── cicd-pro.yml      build production image → push with version + latest tags
  └── notify-hub.yml    (release event) → dispatch with updated version to mcp-hub repo
```

### Mandatory renames in workflows

**`.github/workflows/cicd-rc.yml`**
- Rename the file to `clikalia-mcp-<your-service>-cicd-rc.yml`
- Change `name:` at the top to match (e.g. `clikalia-mcp-widget-service cicd-rc`)
- Change `VERSION_PREFIX` to `<your-service>-mcp-rc`
- Change the image tag to `europe-west1-docker.pkg.dev/infra-359008/docker/<your-service>-mcp:...`

**`.github/workflows/notify-hub.yml`**
- In the `workflows:` array, update the name to match the new `name:` in `cicd-rc.yml`
- Update the version strip prefix in the Get version step if the release tag prefix changes

**`.github/workflows/cicd-pro.yml`**
- Rename the file to `clikalia-mcp-<your-service>-cicd-pro.yml`
- Change `name:` at the top to match
- Change the `tags:` filter to `"<your-service>-mcp-v*"`
- Change both image tags to use `<your-service>-mcp`

**`release-please-config.json`**
- Change `"package-name"` to `"<your-service>-mcp"`

**`.release-please-manifest.json`**
- The key must match the directory name (default: `"service-mcp"`)

### Required secrets (set at org level — no per-repo setup needed)

| Secret | Used by | Description |
|--------|---------|-------------|
| `GITHUB_TOKEN` | `release-please.yml` | Built-in GitHub token — always available, no setup needed |
| `GCLOUD_API` | `cicd-rc.yml`, `cicd-pro.yml` | GCP service account key for pushing to Artifact Registry |
| `PAT_TOKEN` | `cicd-rc.yml`, `cicd-pro.yml` | PAT to call `workflows-infra` reusable workflows |
| `MCP_HUB_DISPATCH_TOKEN` | `notify-hub.yml` | Fine-grained PAT: Contents:write on `clikalia-mcp-hub` |

### Conventional commits (required for release-please)

| Prefix | Version bump | Example |
|--------|-------------|---------|
| `feat:` | minor | `feat: add delete_widget tool` |
| `fix:` | patch | `fix: handle 429 rate limit in widget client` |
| `feat!:` or `BREAKING CHANGE:` | major | `feat!: rename tool list_widgets to search_widgets` |
| `chore:`, `docs:`, `test:`, `refactor:` | none | no release PR update |

---

## Checklist before opening a PR

- [ ] All `REPLACE_ME` / `my-service` / `MyService` strings replaced
- [ ] `toolDefinitions.ts` — tools defined with correct schemas and annotations
- [ ] `serviceClient.ts` — all tool methods implemented and tested
- [ ] `mcpServer.ts` — all tool handlers wired up
- [ ] `permissions.ts` — roles and tool sets match `toolDefinitions.ts`
- [ ] `mcp-hub.json` — all fields filled, `tools` array complete
- [ ] `deploy/DEPLOY.md` read — clikalia-infra values file created
- [ ] Doppler project and secrets configured
- [ ] `.env.example` — new variables documented
- [ ] `README.md` — tools table updated
- [ ] `.github/workflows/cicd-rc.yml` — renamed, `name:` updated, `VERSION_PREFIX` and image tag updated
- [ ] `.github/workflows/cicd-pro.yml` — renamed, tag filter and image tags updated
- [ ] `.github/workflows/notify-hub.yml` — `workflows:` array updated to match new `cicd-rc.yml` name
- [ ] `release-please-config.json` — `package-name` updated
- [ ] `npm run build` passes (TypeScript compiles without errors)
- [ ] `npm test` passes (all tests green)
- [ ] `npm run lint` passes (no warnings)
- [ ] Docker build succeeds (`docker build --target production -t test .`)
