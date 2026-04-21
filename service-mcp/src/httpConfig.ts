import { URL } from "node:url";
import type { AuthMode, HttpConfig, OAuthConfig } from "./types.js";
import { AppError, positiveIntegerFromString, requireEnv } from "./utils.js";

const SUPPORTED_AUTH_MODES = new Set<string>(["none", "api-key", "oauth"]);

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && (value as string).trim().length > 0 ? (value as string).trim() : undefined;
}

function parseCsv(value: unknown): string[] {
  return String(value ?? "").split(",").map((e) => e.trim()).filter(Boolean);
}

function normalizeAuthMode(value: unknown): AuthMode {
  const mode = String(value ?? "none").trim().toLowerCase();
  if (!SUPPORTED_AUTH_MODES.has(mode)) throw new AppError('AUTH_MODE must be one of: "none", "api-key", "oauth".');
  return mode as AuthMode;
}

function normalizeBaseUrl(value: unknown, fieldName: string): URL {
  try {
    const url = new URL(String(value));
    return url.href.endsWith("/") ? url : new URL(`${url.href}/`);
  } catch {
    throw new AppError(`${fieldName} must be a valid absolute URL.`);
  }
}

function buildOAuthConfig(env: Record<string, string | undefined>): OAuthConfig {
  const publicBaseUrl    = normalizeBaseUrl(requireEnv(env, "PUBLIC_BASE_URL"), "PUBLIC_BASE_URL");
  const tenantId         = optionalText(env["OAUTH_TENANT_ID"])      ?? requireEnv(env, "TENANT_ID");
  const authorityHost    = optionalText(env["OAUTH_AUTHORITY_HOST"]) ?? optionalText(env["AUTHORITY_HOST"]) ?? "https://login.microsoftonline.com";
  const resourceClientId = optionalText(env["OAUTH_RESOURCE_CLIENT_ID"]) ?? requireEnv(env, "CLIENT_ID");
  const appIdUri         = optionalText(env["OAUTH_APP_ID_URI"])     ?? `api://${resourceClientId}`;
  const scopeName        = optionalText(env["OAUTH_SCOPE_NAME"])     ?? "access_as_user";
  const requestedScopes  = parseCsv(env["OAUTH_SCOPES_SUPPORTED"]).length > 0
    ? parseCsv(env["OAUTH_SCOPES_SUPPORTED"])
    : [`${appIdUri}/${scopeName}`];
  const requiredScopes   = parseCsv(env["OAUTH_REQUIRED_SCOPES"]).length > 0
    ? parseCsv(env["OAUTH_REQUIRED_SCOPES"])
    : [scopeName];
  const allowedAudiences = parseCsv(env["OAUTH_ALLOWED_AUDIENCES"]).length > 0
    ? parseCsv(env["OAUTH_ALLOWED_AUDIENCES"])
    : [resourceClientId, appIdUri];
  const issuerUrl        = optionalText(env["OAUTH_ISSUER_URL"])
    ?? `${authorityHost.replace(/\/+$/, "")}/${encodeURIComponent(tenantId)}/v2.0`;
  const resourceName     = optionalText(env["OAUTH_RESOURCE_NAME"]) ?? "My Service MCP";
  const claudeRedirectUri = optionalText(env["OAUTH_CLAUDE_REDIRECT_URI"]) ?? "https://claude.ai/api/mcp/auth_callback";
  const allowedEmailDomains = parseCsv(env["OAUTH_ALLOWED_EMAIL_DOMAINS"]).map((d) => d.toLowerCase());
  const claudeAppClientId   = requireEnv(env, "OAUTH_CLIENT_APP_CLIENT_ID");

  return {
    tenantId, authorityHost, issuerUrl,
    publicBaseUrl,
    mcpUrl: new URL("mcp", publicBaseUrl),
    resourceClientId, appIdUri, requestedScopes, requiredScopes,
    allowedAudiences, resourceName, claudeRedirectUri,
    allowedEmailDomains, claudeAppClientId,
  };
}

export function loadHttpConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): HttpConfig {
  const authMode         = normalizeAuthMode(env["AUTH_MODE"]);
  const host             = optionalText(env["HOST"]) ?? "0.0.0.0";
  const port             = positiveIntegerFromString(env["PORT"], 3000, "PORT");
  const requestTimeoutMs = positiveIntegerFromString(env["SERVER_REQUEST_TIMEOUT_MS"], 310_000, "SERVER_REQUEST_TIMEOUT_MS");
  const allowedHosts     = parseCsv(env["ALLOWED_HOSTS"]);

  const config: HttpConfig = { host, port, requestTimeoutMs, allowedHosts, authMode, health: { startedAt: new Date() } };

  if (authMode === "oauth")   config.oauth   = buildOAuthConfig(env);
  if (authMode === "api-key") config.apiKey  = requireEnv(env, "API_KEY");

  return config;
}
