/**
 * Outbound OAuth2 Client Credentials token provider for Microsoft Entra.
 *
 * Use this when your service client needs to call a Microsoft API
 * (Graph, Defender, custom protected API) using the app’s own identity.
 *
 * Required env vars: TENANT_ID, CLIENT_ID, CLIENT_SECRET
 * Optional:          AUTHORITY_HOST (default: https://login.microsoftonline.com)
 */

import { AppError, requireEnv } from "./utils.js";

const DEFAULT_AUTHORITY_HOST = "https://login.microsoftonline.com";
const TOKEN_RENEWAL_BUFFER_MS = 2 * 60 * 1000;

interface TokenCacheEntry {
  accessToken: string;
  expiresAt: number;
}

interface TokenProviderOptions {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  authorityHost?: string;
  timeoutMs?: number;
}

export class ClientCredentialsTokenProvider {
  readonly #tenantId: string;
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #authorityHost: string;
  readonly #timeoutMs: number;
  readonly #cache = new Map<string, TokenCacheEntry>();

  constructor({ tenantId, clientId, clientSecret, authorityHost = DEFAULT_AUTHORITY_HOST, timeoutMs = 30_000 }: TokenProviderOptions) {
    this.#tenantId = tenantId;
    this.#clientId = clientId;
    this.#clientSecret = clientSecret;
    this.#authorityHost = authorityHost.replace(/\/+$/, "");
    this.#timeoutMs = timeoutMs;
  }

  async getToken(scope: string): Promise<string> {
    const cached = this.#cache.get(scope);
    if (cached && cached.expiresAt > Date.now() + TOKEN_RENEWAL_BUFFER_MS) return cached.accessToken;
    return this.#acquireToken(scope);
  }

  async #acquireToken(scope: string): Promise<string> {
    const url = `${this.#authorityHost}/${this.#tenantId}/oauth2/v2.0/token`;
    const body = new URLSearchParams({ grant_type: "client_credentials", client_id: this.#clientId, client_secret: this.#clientSecret, scope });

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (err) {
      throw new AppError(`Token acquisition failed: ${(err as Error)?.message ?? String(err)}`, { code: "TOKEN_ACQUISITION_FAILED" });
    }

    const json = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      throw new AppError(
        `Token endpoint returned HTTP ${response.status}: ${(json["error_description"] ?? json["error"] ?? "unknown error") as string}`,
        { code: "TOKEN_ENDPOINT_ERROR" },
      );
    }

    const accessToken = json["access_token"];
    const expiresIn = Number(json["expires_in"] ?? 3600);

    if (typeof accessToken !== "string" || accessToken.length === 0) {
      throw new AppError("Token endpoint did not return an access_token.", { code: "TOKEN_MISSING" });
    }

    this.#cache.set(scope, { accessToken, expiresAt: Date.now() + expiresIn * 1000 });
    return accessToken;
  }
}

/**
 * Factory — reads standard env vars and returns a ready token provider.
 *
 * @example
 * import { createTokenProviderFromEnv } from "./auth.js";
 * const tokens = createTokenProviderFromEnv(env);
 * const token  = await tokens.getToken("https://graph.microsoft.com/.default");
 */
export function createTokenProviderFromEnv(env: Record<string, string | undefined> = process.env as Record<string, string | undefined>): ClientCredentialsTokenProvider {
  const tenantId     = requireEnv(env, "TENANT_ID");
  const clientId     = requireEnv(env, "CLIENT_ID");
  const clientSecret = requireEnv(env, "CLIENT_SECRET");
  const authorityHost = env["AUTHORITY_HOST"]?.trim() || DEFAULT_AUTHORITY_HOST;
  return new ClientCredentialsTokenProvider({ tenantId, clientId, clientSecret, authorityHost });
}
