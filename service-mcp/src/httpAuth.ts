/**
 * Inbound authentication middleware.
 *
 * Supported AUTH_MODE values:
 *   none         — No authentication (dev/internal only)
 *   api-key      — Static key via X-API-Key header (simple deployments)
 *   oauth        — Microsoft Entra JWT bearer token with app-role RBAC
 *
 * In oauth mode the validated identity is attached to req.identity:
 *   { principal, roles, tenantId, objectId, authType: "oauth" }
 *
 * `roles` is sourced exclusively from the `roles` claim in the access token
 * issued for the resource app registered in Entra. No database lookup is made.
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { Request, Response, NextFunction, Application } from "express";
import type { AuthInfo, HttpConfig, Identity, Logger, OAuthRuntime } from "./types.js";
import { AppError, sanitizeSensitiveText } from "./utils.js";
import { getValidRoles } from "./permissions.js";

// Augment Express Request with MCP-specific fields.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId?: string;
      identity?: Identity | null;
      auth?: AuthInfo;
    }
  }
}

let cachedOAuthRuntime: { cacheKey: string; runtime: OAuthRuntime } | null = null;

// ── OIDC / JWKS discovery ─────────────────────────────────────────────────────

async function discoverOidcMetadata(config: HttpConfig): Promise<Record<string, unknown>> {
  const url = `${config.oauth!.issuerUrl.replace(/\/+$/, "")}/.well-known/openid-configuration`;
  const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new AppError(`Failed to fetch OpenID configuration from ${url}. HTTP ${res.status}.`);
  return res.json() as Promise<Record<string, unknown>>;
}

// ── Issuer normalisation ────────────────────────────────────────────────────────────

function addIssuerCandidate(issuers: Set<string>, value: unknown): void {
  if (typeof value !== "string" || !value.trim()) return;
  const n = value.trim().replace(/\/+$/, "");
  if (n) { issuers.add(n); issuers.add(`${n}/`); }
}

function buildAllowedIssuers(config: HttpConfig, metadataIssuer: string): string[] {
  const issuers = new Set<string>();
  addIssuerCandidate(issuers, metadataIssuer);
  addIssuerCandidate(issuers, config.oauth!.issuerUrl);
  const tenantId = String(config.oauth!.tenantId ?? "").trim();
  if (!tenantId) return [...issuers];
  for (const candidate of [metadataIssuer, config.oauth!.issuerUrl]) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    try {
      const url      = new URL(candidate);
      const v2Suffix = `/${encodeURIComponent(tenantId)}/v2.0`;
      if (!url.pathname.replace(/\/+$/, "").endsWith(v2Suffix)) continue;
      const isLoopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
      const isEntra    = /^login\.microsoftonline\./i.test(url.hostname);
      if (isLoopback || isEntra) addIssuerCandidate(issuers, `${url.origin}/${encodeURIComponent(tenantId)}`);
      if (isEntra) addIssuerCandidate(issuers, `https://sts.windows.net/${encodeURIComponent(tenantId)}/`);
    } catch { /* ignore invalid URLs */ }
  }
  return [...issuers];
}

// ── Scope / audience helpers ────────────────────────────────────────────────────────

function buildScopes(payload: JWTPayload & Record<string, unknown>): string[] {
  const scopes = new Set<string>();
  if (typeof payload["scp"] === "string") (payload["scp"] as string).split(/\s+/).filter(Boolean).forEach((s) => scopes.add(s));
  if (Array.isArray(payload["roles"]))    (payload["roles"] as unknown[]).filter(Boolean).forEach((r) => scopes.add(String(r)));
  return [...scopes];
}

function withScopeAliases(scopes: string[], appIdUri: string): string[] {
  const out = new Set<string>();
  for (const scope of scopes) {
    if (typeof scope !== "string" || !scope.trim()) continue;
    const s = scope.trim();
    out.add(s);
    const slash = s.lastIndexOf("/");
    if (slash !== -1 && slash < s.length - 1) out.add(s.slice(slash + 1));
    else if (appIdUri) out.add(`${appIdUri}/${s}`);
  }
  return [...out];
}

// ── JWT utilities ─────────────────────────────────────────────────────────────

function extractPrincipal(payload: JWTPayload & Record<string, unknown>): string | null {
  for (const key of ["preferred_username", "upn", "email", "unique_name"]) {
    if (typeof payload[key] === "string" && (payload[key] as string).trim()) return (payload[key] as string).trim();
  }
  return null;
}

function normalizeAudience(aud: unknown): string[] {
  if (typeof aud === "string" && aud.trim()) return [aud.trim()];
  if (Array.isArray(aud)) return (aud as unknown[]).filter((v) => typeof v === "string" && (v as string).trim()).map((v) => (v as string).trim());
  return [];
}

function decodeJwtPart(part: string): Record<string, unknown> | null {
  if (typeof part !== "string" || !part) return null;
  try { return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>; } catch { return null; }
}

function asIsoTime(value: unknown): string | null {
  if (typeof value !== "number" || Number.isNaN(value)) return null;
  try { return new Date(value * 1000).toISOString(); } catch { return null; }
}

function buildJwtDiagnostics(token: string): Record<string, unknown> {
  if (typeof token !== "string" || !token) return { tokenFormat: "missing" };
  const parts = token.split(".");
  if (parts.length !== 3) return { tokenFormat: "non-jwt", segmentCount: parts.length };
  const header  = decodeJwtPart(parts[0]);
  const payload = decodeJwtPart(parts[1]);
  if (!header || !payload) return { tokenFormat: "jwt-unparseable", hasHeader: Boolean(header), hasPayload: Boolean(payload) };
  return {
    tokenFormat:     "jwt",
    headerAlg:       typeof header["alg"] === "string"  ? header["alg"] : null,
    headerKid:       typeof header["kid"] === "string"  ? sanitizeSensitiveText(header["kid"]) : null,
    issuer:          typeof payload["iss"] === "string" ? sanitizeSensitiveText(payload["iss"]) : null,
    audience:        normalizeAudience(payload["aud"]).map((v) => sanitizeSensitiveText(v)),
    tenantId:        typeof payload["tid"] === "string" ? sanitizeSensitiveText(payload["tid"]) : null,
    authorizedParty: typeof payload["azp"] === "string" ? sanitizeSensitiveText(payload["azp"]) : null,
    subject:         typeof payload["sub"] === "string" ? sanitizeSensitiveText(payload["sub"]) : null,
    scopes:          typeof payload["scp"] === "string" ? (payload["scp"] as string).split(/\s+/).filter(Boolean) : [],
    roles:           Array.isArray(payload["roles"])    ? (payload["roles"] as unknown[]).map((r) => sanitizeSensitiveText(String(r))) : [],
    expiresAt:       asIsoTime(payload["exp"]),
    issuedAt:        asIsoTime(payload["iat"]),
  };
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (typeof authHeader !== "string") return null;
  return authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
}

function principalDomain(principal: string): string | null {
  const at = principal.lastIndexOf("@");
  return at === -1 ? null : (principal.slice(at + 1).trim().toLowerCase() || null);
}

function buildWwwAuthenticateHeader({ errorCode, message, requiredScopes = [], resourceMetadataUrl = null }: { errorCode: string; message: string; requiredScopes?: string[]; resourceMetadataUrl?: string | null }): string {
  let h = `Bearer error="${errorCode}", error_description="${message}"`;
  if (requiredScopes.length > 0) h += `, scope="${requiredScopes.join(" ")}"`;
  if (resourceMetadataUrl)       h += `, resource_metadata="${resourceMetadataUrl}"`;
  return h;
}

// ── Identity resolution ──────────────────────────────────────────────────────────────

export async function resolveOAuthIdentity(authInfo: AuthInfo, config: HttpConfig): Promise<Identity> {
  if (!authInfo?.tenantId) throw new AppError("OAuth token did not include a tenant ID.", { statusCode: 403 });
  if (authInfo.tenantId !== config.oauth!.tenantId)
    throw new AppError("Forbidden. The authenticated user does not belong to the allowed Entra tenant.", { statusCode: 403 });

  if (config.oauth!.allowedEmailDomains.length > 0) {
    if (!authInfo.principal)
      throw new AppError("OAuth token did not include an email-like principal required for domain validation.", { statusCode: 403 });
    const domain = principalDomain(authInfo.principal);
    if (!domain || !config.oauth!.allowedEmailDomains.includes(domain))
      throw new AppError("Forbidden. The authenticated user does not belong to an allowed organisation domain.", { statusCode: 403 });
  }

  const validRoles = new Set(getValidRoles());
  const roles      = (authInfo.roles ?? []).filter((r) => validRoles.has(r));

  if (roles.length === 0)
    throw new AppError(
      `Forbidden. The access token does not include a valid role. Assign one of [${[...validRoles].join(", ")}] in the Entra app registration.`,
      { statusCode: 403 },
    );

  return {
    principal: authInfo.principal ?? authInfo.subject ?? "unknown",
    roles, tenantId: authInfo.tenantId, objectId: authInfo.objectId ?? null, authType: "oauth",
  };
}

// ── OAuth runtime ───────────────────────────────────────────────────────────────

export async function prepareOAuthRuntime(config: HttpConfig, logger?: Logger | null): Promise<OAuthRuntime> {
  const cacheKey = JSON.stringify(config.oauth);
  if (cachedOAuthRuntime?.cacheKey === cacheKey) return cachedOAuthRuntime.runtime;

  const oidcMetadata = await discoverOidcMetadata(config);
  const jwks = createRemoteJWKSet(new URL(oidcMetadata["jwks_uri"] as string));

  const oauthMetadata = {
    issuer:                                (oidcMetadata["issuer"] ?? config.oauth!.issuerUrl) as string,
    authorization_endpoint:                oidcMetadata["authorization_endpoint"] as string,
    token_endpoint:                        oidcMetadata["token_endpoint"] as string,
    jwks_uri:                              oidcMetadata["jwks_uri"] as string,
    response_types_supported:              (oidcMetadata["response_types_supported"] ?? ["code"]) as string[],
    code_challenge_methods_supported:      (oidcMetadata["code_challenge_methods_supported"] ?? ["S256"]) as string[],
    grant_types_supported:                 (oidcMetadata["grant_types_supported"] ?? ["authorization_code", "refresh_token"]) as string[],
    token_endpoint_auth_methods_supported: (oidcMetadata["token_endpoint_auth_methods_supported"] ?? ["none", "client_secret_post"]) as string[],
    scopes_supported:                      config.oauth!.requestedScopes,
  };

  const allowedIssuers = buildAllowedIssuers(config, oauthMetadata.issuer);

  const verifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const { payload } = await jwtVerify(token, jwks, { issuer: allowedIssuers });
      const p = payload as JWTPayload & Record<string, unknown>;

      const tokenAud = Array.isArray(p["aud"]) ? p["aud"] as string[] : typeof p["aud"] === "string" ? [p["aud"]] : [];
      if (!config.oauth!.allowedAudiences.some((a) => tokenAud.includes(a))) throw new Error(`unexpected "aud" claim value`);

      const scopes  = withScopeAliases(buildScopes(p), config.oauth!.appIdUri);
      const authInfo: AuthInfo = {
        token,
        clientId:  String(p["azp"] ?? p["appid"] ?? p["client_id"] ?? "unknown"),
        scopes,
        roles:     Array.isArray(p["roles"]) ? (p["roles"] as unknown[]).filter((r) => typeof r === "string" && (r as string).trim()).map(String) : [],
        expiresAt: Number(p["exp"] ?? 0),
        subject:   typeof p["sub"] === "string" ? p["sub"] : null,
        tenantId:  typeof p["tid"] === "string" ? p["tid"] : null,
        objectId:  typeof p["oid"] === "string" ? p["oid"] : null,
        principal: extractPrincipal(p),
      };

      logger?.debug("oauth_token_verified", { clientId: authInfo.clientId, tenantId: authInfo.tenantId, roles: authInfo.roles });
      return authInfo;
    },
  };

  const runtime: OAuthRuntime = { oauthMetadata, verifier };
  cachedOAuthRuntime = { cacheKey, runtime };
  return runtime;
}

// ── Auth setup factory ──────────────────────────────────────────────────────────────

interface AuthSetup {
  middleware: ((req: Request, res: Response, next: NextFunction) => void) | null;
  install(app: Application): Application;
}

export async function createAuthSetup(config: HttpConfig, logger?: Logger | null): Promise<AuthSetup> {
  if (config.authMode === "none") {
    return { middleware: null, install: (app) => app };
  }

  if (config.authMode === "api-key") {
    return {
      middleware(req: Request, res: Response, next: NextFunction): void {
        const provided = req.header("x-api-key");
        if (provided !== config.apiKey) {
          res.status(401).json({ error: "Unauthorized", message: "Missing or invalid X-API-Key header." });
          return;
        }
        next();
      },
      install: (app) => app,
    };
  }

  const oauthRuntime = await prepareOAuthRuntime(config, logger);
  const metadataUrl  = getOAuthProtectedResourceMetadataUrl(config.oauth!.mcpUrl);

  return {
    middleware(req: Request, res: Response, next: NextFunction): void {
      const token = extractBearerToken(req.header("authorization"));
      if (!token) {
        res.set("WWW-Authenticate", buildWwwAuthenticateHeader({
          errorCode: "invalid_token", message: "Missing Authorization header",
          requiredScopes: config.oauth!.requiredScopes, resourceMetadataUrl: metadataUrl,
        }));
        res.status(401).json({ error: "invalid_token", error_description: "Missing Authorization header" });
        return;
      }

      oauthRuntime.verifier.verifyAccessToken(token)
        .then(async (authInfo) => {
          const hasAllScopes = config.oauth!.requiredScopes.every((s) => authInfo.scopes.includes(s));
          if (!hasAllScopes) {
            res.set("WWW-Authenticate", buildWwwAuthenticateHeader({ errorCode: "insufficient_scope", message: "Insufficient scope", requiredScopes: config.oauth!.requiredScopes, resourceMetadataUrl: metadataUrl }));
            res.status(403).json({ error: "insufficient_scope", error_description: "Insufficient scope" }); return;
          }
          if (typeof authInfo.expiresAt !== "number" || Number.isNaN(authInfo.expiresAt)) {
            res.set("WWW-Authenticate", buildWwwAuthenticateHeader({ errorCode: "invalid_token", message: "Token has no expiration time", requiredScopes: config.oauth!.requiredScopes, resourceMetadataUrl: metadataUrl }));
            res.status(401).json({ error: "invalid_token", error_description: "Token has no expiration time" }); return;
          }
          if (authInfo.expiresAt < Date.now() / 1000) {
            res.set("WWW-Authenticate", buildWwwAuthenticateHeader({ errorCode: "invalid_token", message: "Token has expired", requiredScopes: config.oauth!.requiredScopes, resourceMetadataUrl: metadataUrl }));
            res.status(401).json({ error: "invalid_token", error_description: "Token has expired" }); return;
          }
          req.auth     = authInfo;
          req.identity = await resolveOAuthIdentity(authInfo, config);
          next();
        })
        .catch((err: unknown) => {
          if (!(err instanceof AppError)) {
            logger?.warn("oauth_bearer_auth_failed", { error: sanitizeSensitiveText(err instanceof Error ? err.message : String(err)), jwtDiagnostics: buildJwtDiagnostics(token) });
            res.set("WWW-Authenticate", buildWwwAuthenticateHeader({ errorCode: "invalid_token", message: "Invalid access token", requiredScopes: config.oauth!.requiredScopes, resourceMetadataUrl: metadataUrl }));
            res.status(401).json({ error: "invalid_token", error_description: "Invalid access token" }); return;
          }
          const statusCode = err.statusCode ?? 401;
          logger?.warn("oauth_identity_resolution_failed", { error: sanitizeSensitiveText(err.message) });
          res.status(statusCode).json({ error: statusCode === 403 ? "Forbidden" : "Unauthorized", message: sanitizeSensitiveText(err.message) });
        });
    },

    install(app: Application): Application {
      const serverOrigin         = config.oauth!.publicBaseUrl.origin;
      const resourceMetadataPath = new URL(getOAuthProtectedResourceMetadataUrl(config.oauth!.mcpUrl)).pathname;

      const proxyMetadata = {
        issuer: serverOrigin,
        authorization_endpoint: `${serverOrigin}/authorize`,
        token_endpoint:         `${serverOrigin}/token`,
        registration_endpoint:  `${serverOrigin}/register`,
        jwks_uri:               oauthRuntime.oauthMetadata.jwks_uri,
        response_types_supported:              ["code"],
        code_challenge_methods_supported:      oauthRuntime.oauthMetadata.code_challenge_methods_supported,
        grant_types_supported:                 ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported:                      config.oauth!.requestedScopes,
      };

      const protectedResourceMetadata = {
        resource:              config.oauth!.appIdUri,
        authorization_servers: [serverOrigin],
        scopes_supported:      config.oauth!.requestedScopes,
        resource_name:         config.oauth!.resourceName,
      };

      app.get("/.well-known/oauth-authorization-server", (_req, res) => res.json(proxyMetadata));
      app.get(resourceMetadataPath, (_req, res) => res.json(protectedResourceMetadata));
      if (resourceMetadataPath !== "/.well-known/oauth-protected-resource")
        app.get("/.well-known/oauth-protected-resource", (_req, res) => res.json(protectedResourceMetadata));

      app.post("/register", (req: Request, res: Response) => {
        res.status(201).json({
          client_id:                config.oauth!.claudeAppClientId,
          client_secret_expires_at: 0,
          redirect_uris:            Array.isArray((req.body as Record<string, unknown>)?.redirect_uris)
            ? (req.body as Record<string, unknown>).redirect_uris
            : [config.oauth!.claudeRedirectUri],
          grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none",
        });
      });

      app.get("/authorize", (req: Request, res: Response) => {
        const azureUrl = new URL(oauthRuntime.oauthMetadata.authorization_endpoint);
        for (const [key, value] of Object.entries(req.query as Record<string, string>)) {
          if (key === "resource") continue;
          azureUrl.searchParams.set(key, String(value));
        }
        res.redirect(302, azureUrl.toString());
      });

      app.post("/token", async (req: Request, res: Response) => {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries((req.body as Record<string, string>) ?? {})) {
          if (key === "resource") continue;
          params.set(key, String(value));
        }
        try {
          const upstream = await fetch(oauthRuntime.oauthMetadata.token_endpoint, {
            method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: params.toString(), signal: AbortSignal.timeout(15_000),
          });
          const body = await upstream.text();
          res.status(upstream.status).set("Content-Type", upstream.headers.get("content-type") ?? "application/json").send(body);
        } catch (err) {
          logger?.warn("oauth_token_proxy_failed", { error: err instanceof Error ? err.message : String(err) });
          res.status(502).json({ error: "upstream_error", error_description: "Failed to reach authorization server." });
        }
      });

      return app;
    },
  };
}

// ── Helpers used by /readyz ─────────────────────────────────────────────────────────────

export function describeAuthMode(config: HttpConfig): Record<string, unknown> {
  if (config.authMode === "oauth") {
    return {
      mode: "oauth", issuer: config.oauth!.issuerUrl, mcpUrl: config.oauth!.mcpUrl.href,
      scopesSupported: config.oauth!.requestedScopes, requiredScopes: config.oauth!.requiredScopes,
      allowedAudiences: config.oauth!.allowedAudiences, allowedEmailDomains: config.oauth!.allowedEmailDomains,
      authorization: "Entra app roles (see permissions.ts)",
    };
  }
  if (config.authMode === "api-key") return { mode: "api-key" };
  return { mode: "none", note: "Intended only for controlled internal environments." };
}

export function sanitizeAuthError(error: unknown): string {
  return sanitizeSensitiveText(error instanceof Error ? error.message : String(error));
}
