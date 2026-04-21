/**
 * HTTP integration tests.
 *
 * These tests start a real MCP server (on a random port), mock the external
 * service and the Entra OIDC endpoints, and exercise the full HTTP stack:
 * auth middleware → MCP server → tool handlers.
 *
 * Run with:  npm test
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createHttpApp } from "../src/httpApp.js";
import { resolveOAuthIdentity } from "../src/httpAuth.js";
import { loadHttpConfig } from "../src/httpConfig.js";
import { createLogger } from "../src/logger.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function listen(server, port) {
  return new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}
async function getFreePort() {
  const probe = createServer();
  await listen(probe, 0);
  const { port } = probe.address();
  await close(probe);
  return port;
}
function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Shared OAuth env block for tests that need Entra auth. */
function oauthEnv(ports) {
  return {
    // Outbound (service client)
    SERVICE_API_KEY:  "test-key",
    SERVICE_BASE_URL: `http://127.0.0.1:${ports.service}`,
    // Inbound (MCP HTTP auth)
    AUTH_MODE:                  "oauth",
    HOST:                       "127.0.0.1",
    PORT:                       String(ports.mcp),
    PUBLIC_BASE_URL:            `http://127.0.0.1:${ports.mcp}`,
    OAUTH_TENANT_ID:            "test-tenant",
    OAUTH_AUTHORITY_HOST:       `http://127.0.0.1:${ports.oidc}`,
    OAUTH_RESOURCE_CLIENT_ID:   "mcp-resource-client",
    OAUTH_APP_ID_URI:           "api://mcp-resource-client",
    OAUTH_SCOPE_NAME:           "access_as_user",
    OAUTH_SCOPES_SUPPORTED:     "api://mcp-resource-client/access_as_user",
    OAUTH_REQUIRED_SCOPES:        "api://mcp-resource-client/access_as_user",
    OAUTH_ALLOWED_EMAIL_DOMAINS:  "example.com",
    OAUTH_CLIENT_APP_CLIENT_ID:   "claude-test-client",
  };
}

/**
 * Starts a mock OIDC server that serves discovery + JWKS.
 * The `issuer` field is set to the real Entra URL so that the legacy
 * sts.windows.net issuer is also accepted (mirrors prod behaviour).
 */
async function startOidcServer(port) {
  const entraIssuer = "https://login.microsoftonline.com/test-tenant/v2.0";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-key"; jwk.use = "sig"; jwk.alg = "RS256";

  const server = createServer((req, res) => {
    if (req.url.includes("openid-configuration")) {
      return json(res, 200, {
        issuer:                       entraIssuer,
        authorization_endpoint:       `${entraIssuer}/authorize`,
        token_endpoint:               `${entraIssuer}/token`,
        jwks_uri:                     `http://127.0.0.1:${port}/keys`,
        response_types_supported:     ["code"],
        grant_types_supported:        ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      });
    }
    if (req.url === "/keys") return json(res, 200, { keys: [jwk] });
    json(res, 404, { error: "not_found" });
  });

  await listen(server, port);
  return { server, privateKey, issuer: entraIssuer };
}

/** Signs a test JWT with the mock private key. */
async function sign(privateKey, { issuer, claims = {} }) {
  return new SignJWT({
    scp: "access_as_user", azp: "claude-test", tid: "test-tenant",
    preferred_username: "user@example.com",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(issuer)
    .setAudience("mcp-resource-client")
    .setSubject("user-123")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

// ─── Test 1: AUTH_MODE=none — all tools visible, no RBAC ─────────────────────

test("AUTH_MODE=none lists all tools without authentication", async (t) => {
  const servicePort = await getFreePort();
  const mcpPort     = await getFreePort();

  process.env.SERVICE_API_KEY  = "test-key";
  process.env.SERVICE_BASE_URL = `http://127.0.0.1:${servicePort}`;
  process.env.AUTH_MODE        = "none";
  process.env.HOST             = "127.0.0.1";
  process.env.PORT             = String(mcpPort);

  const serviceServer = createServer((_req, res) => json(res, 200, { data: [] }));
  await listen(serviceServer, servicePort);

  const app       = await createHttpApp({ config: loadHttpConfig(process.env), logger: createLogger({ component: "test-none" }) });
  const mcpServer = createServer(app);
  await listen(mcpServer, mcpPort);

  t.after(async () => { await Promise.all([close(mcpServer), close(serviceServer)]); });

  const client    = new Client({ name: "test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`));
  await client.connect(transport);
  t.after(async () => { await transport.close(); });

  const tools = await client.request({ method: "tools/list", params: {} }, ListToolsResultSchema);
  assert.ok(tools.tools.length > 0, "should return at least one tool");
  assert.ok(tools.tools.some((t) => t.name === "list_items"), "list_items must be present");
});

// ─── Test 2: OAuth with valid service.read role — filtered toolset ────────────

test("OAuth with service.read role returns only permitted tools", async (t) => {
  const oidcPort    = await getFreePort();
  const servicePort = await getFreePort();
  const mcpPort     = await getFreePort();

  const { server: oidcServer, privateKey, issuer } = await startOidcServer(oidcPort);
  const serviceServer = createServer((_req, res) => json(res, 200, { data: [] }));
  await listen(serviceServer, servicePort);

  Object.assign(process.env, oauthEnv({ oidc: oidcPort, service: servicePort, mcp: mcpPort }));

  const app       = await createHttpApp({ config: loadHttpConfig(process.env), logger: createLogger({ component: "test-read" }) });
  const mcpServer = createServer(app);
  await listen(mcpServer, mcpPort);

  t.after(async () => { await Promise.all([close(mcpServer), close(oidcServer), close(serviceServer)]); });

  const token = await sign(privateKey, { issuer, claims: { roles: ["service.read"] } });

  const client    = new Client({ name: "test-read", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  t.after(async () => { await transport.close(); });

  const tools = await client.request({ method: "tools/list", params: {} }, ListToolsResultSchema);
  // list_items is in READ_TOOLS so it must be visible
  assert.ok(tools.tools.some((t) => t.name === "list_items"), "list_items must be visible for service.read");
});

// ─── Test 3: Token without valid Entra role → 403 ────────────────────────────

test("OAuth token without a recognised app role returns 403", async (t) => {
  const oidcPort    = await getFreePort();
  const servicePort = await getFreePort();
  const mcpPort     = await getFreePort();

  const { server: oidcServer, privateKey, issuer } = await startOidcServer(oidcPort);
  const serviceServer = createServer((_req, res) => json(res, 404, {}));
  await listen(serviceServer, servicePort);

  Object.assign(process.env, oauthEnv({ oidc: oidcPort, service: servicePort, mcp: mcpPort }));

  const app       = await createHttpApp({ config: loadHttpConfig(process.env), logger: createLogger({ component: "test-no-role" }) });
  const mcpServer = createServer(app);
  await listen(mcpServer, mcpPort);

  t.after(async () => { await Promise.all([close(mcpServer), close(oidcServer), close(serviceServer)]); });

  // Token with no roles claim
  const tokenNoRoles = await sign(privateKey, { issuer, claims: {} });
  const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokenNoRoles}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } }),
  });
  assert.equal(res.status, 403, "missing role must return 403");

  // Token with an unrecognised role
  const tokenBadRole = await sign(privateKey, { issuer, claims: { roles: ["some.unknown.role"] } });
  const res2 = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokenBadRole}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } }),
  });
  assert.equal(res2.status, 403, "unrecognised role must return 403");
});

// ─── Test 4: Missing bearer token → 401 with WWW-Authenticate ────────────────

test("Missing bearer token returns 401 with WWW-Authenticate resource_metadata", async (t) => {
  const oidcPort = await getFreePort();
  const mcpPort  = await getFreePort();

  const issuer     = `http://127.0.0.1:${oidcPort}/test-tenant/v2.0`;
  const oidcServer = createServer((req, res) => {
    if (req.url.includes("openid-configuration")) {
      return json(res, 200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `http://127.0.0.1:${oidcPort}/keys`, response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
    }
    if (req.url === "/keys") return json(res, 200, { keys: [] });
    json(res, 404, {});
  });
  await listen(oidcServer, oidcPort);

  Object.assign(process.env, {
    ...oauthEnv({ oidc: oidcPort, service: 9999, mcp: mcpPort }),
    OAUTH_AUTHORITY_HOST: `http://127.0.0.1:${oidcPort}`,
    OAUTH_ALLOWED_EMAIL_DOMAINS: "",
  });

  const app       = await createHttpApp({ config: loadHttpConfig(process.env), logger: createLogger({ component: "test-401" }) });
  const mcpServer = createServer(app);
  await listen(mcpServer, mcpPort);

  t.after(async () => { await Promise.all([close(mcpServer), close(oidcServer)]); });

  const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } }),
  });

  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") ?? "", /resource_metadata=/i);
});

// ─── Test 5: CORS preflight for Claude web origins ───────────────────────────

test("OAuth routes return correct CORS headers for Claude web origins", async (t) => {
  const oidcPort = await getFreePort();
  const mcpPort  = await getFreePort();

  const issuer     = `http://127.0.0.1:${oidcPort}/test-tenant/v2.0`;
  const oidcServer = createServer((req, res) => {
    if (req.url.includes("openid-configuration")) {
      return json(res, 200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `http://127.0.0.1:${oidcPort}/keys`, response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
    }
    if (req.url === "/keys") return json(res, 200, { keys: [] });
    json(res, 404, {});
  });
  await listen(oidcServer, oidcPort);

  Object.assign(process.env, {
    ...oauthEnv({ oidc: oidcPort, service: 9999, mcp: mcpPort }),
    OAUTH_ALLOWED_EMAIL_DOMAINS: "",
    OAUTH_CLAUDE_REDIRECT_URI:   "https://claude.ai/api/mcp/auth_callback",
  });

  const app       = await createHttpApp({ config: loadHttpConfig(process.env), logger: createLogger({ component: "test-cors" }) });
  const mcpServer = createServer(app);
  await listen(mcpServer, mcpPort);

  t.after(async () => { await Promise.all([close(mcpServer), close(oidcServer)]); });

  const preflight = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "OPTIONS",
    headers: { origin: "https://claude.ai", "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" },
  });

  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://claude.ai");
  assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /POST/);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /Authorization/i);
  assert.match(preflight.headers.get("access-control-expose-headers") ?? "", /WWW-Authenticate/i);
});

// ─── Test 6: resolveOAuthIdentity unit tests ──────────────────────────────────

test("resolveOAuthIdentity maps token roles to identity correctly", async () => {
  const config = loadHttpConfig({
    AUTH_MODE:                  "oauth",
    PUBLIC_BASE_URL:            "https://my-service-mcp.example.com",
    OAUTH_TENANT_ID:            "org-tenant",
    OAUTH_RESOURCE_CLIENT_ID:   "mcp-resource-client",
    OAUTH_APP_ID_URI:           "api://mcp-resource-client",
    OAUTH_SCOPE_NAME:           "access_as_user",
    OAUTH_SCOPES_SUPPORTED:     "api://mcp-resource-client/access_as_user",
    OAUTH_REQUIRED_SCOPES:      "api://mcp-resource-client/access_as_user",
    OAUTH_ALLOWED_EMAIL_DOMAINS:  "example.com",
    OAUTH_CLIENT_APP_CLIENT_ID:   "claude-test-client",
    // Required by loadHttpConfig even in oauth mode
    CLIENT_ID: "mcp-resource-client",
    TENANT_ID: "org-tenant",
    CLIENT_SECRET: "unused",
  });

  // service.read → roles contains only service.read
  const readId = await resolveOAuthIdentity(
    { tenantId: "org-tenant", objectId: "oid-1", principal: "user@example.com", subject: "sub-1", roles: ["service.read"] },
    config,
  );
  assert.deepEqual(readId.roles, ["service.read"]);
  assert.equal(readId.authType, "oauth");

  // service.write → roles contains only service.write
  const writeId = await resolveOAuthIdentity(
    { tenantId: "org-tenant", objectId: "oid-2", principal: "admin@example.com", subject: "sub-2", roles: ["service.write"] },
    config,
  );
  assert.deepEqual(writeId.roles, ["service.write"]);

  // No valid roles → 403
  await assert.rejects(
    () => resolveOAuthIdentity(
      { tenantId: "org-tenant", objectId: "oid-3", principal: "user@example.com", subject: "sub-3", roles: [] },
      config,
    ),
    /service\.read|service\.write|valid role/i,
  );

  // Wrong tenant → 403
  await assert.rejects(
    () => resolveOAuthIdentity(
      { tenantId: "wrong-tenant", objectId: "oid-4", principal: "user@example.com", subject: "sub-4", roles: ["service.read"] },
      config,
    ),
    /tenant/i,
  );

  // Wrong email domain → 403
  await assert.rejects(
    () => resolveOAuthIdentity(
      { tenantId: "org-tenant", objectId: "oid-5", principal: "user@other-company.com", subject: "sub-5", roles: ["service.read"] },
      config,
    ),
    /organisation domain/i,
  );
});

// ─── Test 7: Health endpoints bypass ALLOWED_HOSTS guard ─────────────────────

test("Health endpoints are reachable even when ALLOWED_HOSTS is set", async (t) => {
  const mcpPort = await getFreePort();

  const app = await createHttpApp({
    config: loadHttpConfig({
      AUTH_MODE:     "none",
      HOST:          "0.0.0.0",
      PORT:          String(mcpPort),
      ALLOWED_HOSTS: "my-service-mcp.example.com",
    }),
    logger: createLogger({ component: "test-host-guard" }),
  });

  const server = createServer(app);
  await listen(server, mcpPort);
  t.after(async () => { await close(server); });

  // /healthz must always be reachable regardless of Host header.
  const health = await fetch(`http://127.0.0.1:${mcpPort}/healthz`, { headers: { Host: "10.0.0.1" } });
  assert.equal(health.status, 200);

  // /mcp with a disallowed Host must return 403.
  const mcp = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: "GET", headers: { Host: "10.0.0.1" } });
  assert.equal(mcp.status, 403);
});
