/** Shared types used across the MCP server. */

export type AuthMode = "none" | "api-key" | "oauth";

export interface OAuthConfig {
  tenantId: string;
  authorityHost: string;
  issuerUrl: string;
  publicBaseUrl: URL;
  mcpUrl: URL;
  resourceClientId: string;
  appIdUri: string;
  requestedScopes: string[];
  requiredScopes: string[];
  allowedAudiences: string[];
  resourceName: string;
  claudeRedirectUri: string;
  allowedEmailDomains: string[];
  claudeAppClientId: string;
}

export interface HttpConfig {
  host: string;
  port: number;
  requestTimeoutMs: number;
  allowedHosts: string[];
  authMode: AuthMode;
  health: { startedAt: Date };
  oauth?: OAuthConfig;
  apiKey?: string;
}

export interface Logger {
  child(fields?: Record<string, unknown>): Logger;
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface Identity {
  principal: string;
  roles: string[];
  tenantId: string;
  objectId: string | null;
  authType: "oauth";
}

export interface AuthInfo {
  token: string;
  clientId: string;
  scopes: string[];
  roles: string[];
  expiresAt: number;
  subject: string | null;
  tenantId: string | null;
  objectId: string | null;
  principal: string | null;
}

export interface OAuthMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  response_types_supported: string[];
  code_challenge_methods_supported: string[];
  grant_types_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  scopes_supported: string[];
}

export interface OAuthRuntime {
  oauthMetadata: OAuthMetadata;
  verifier: {
    verifyAccessToken(token: string): Promise<AuthInfo>;
  };
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface RequestJsonOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  params?: Record<string, string>;
  timeoutMs?: number;
  serviceLabel?: string;
}

export interface RequestJsonResult {
  status: number;
  data: unknown;
}
