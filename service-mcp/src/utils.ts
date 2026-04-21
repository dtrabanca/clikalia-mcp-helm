import type { RequestJsonOptions, RequestJsonResult } from "./types.js";

const TOKEN_PATTERN = /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi;

export class AppError extends Error {
  code: string;
  statusCode: number | null;

  constructor(message: string, options: { code?: string; statusCode?: number } = {}) {
    super(sanitizeSensitiveText(message));
    this.name = "AppError";
    this.code = options.code ?? "APP_ERROR";
    this.statusCode = options.statusCode ?? null;
  }
}

export function requireEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env?.[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AppError(`Missing required environment variable: ${name}.`);
  }
  return value.trim();
}

export function positiveIntegerFromString(
  value: string | undefined | null,
  fallback: number,
  fieldName: string,
): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new AppError(`${fieldName} must be a positive integer.`);
  }
  return parsed;
}

export function jsonToolResult(payload: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

export function errorToolResult(error: unknown): { content: Array<{ type: "text"; text: string }>; isError: true } {
  const message =
    error instanceof AppError
      ? error.message
      : error instanceof Error
        ? sanitizeSensitiveText(error.message)
        : "Unexpected internal error.";
  return { content: [{ type: "text", text: message }], isError: true };
}

export async function requestJson({
  url,
  method = "GET",
  headers = {},
  body,
  params,
  timeoutMs = 30_000,
  serviceLabel = "Service API",
}: RequestJsonOptions): Promise<RequestJsonResult> {
  const finalUrl = params ? `${url}?${new URLSearchParams(params).toString()}` : url;
  const finalHeaders: Record<string, string> = { Accept: "application/json", ...headers };

  let requestBody: string | undefined;
  const hasContentType = Object.keys(finalHeaders).some((k) => k.toLowerCase() === "content-type");

  if (body !== undefined && body !== null && typeof body === "object" && !hasContentType) {
    finalHeaders["Content-Type"] = "application/json";
    requestBody = JSON.stringify(body);
  } else if (typeof body === "string") {
    requestBody = body;
  }

  try {
    const response = await fetch(finalUrl, {
      method,
      headers: finalHeaders,
      body: requestBody,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await response.text();
    const parsed = parseMaybeJson(text);

    if (!response.ok) {
      throw buildHttpError({ response, parsedBody: parsed, rawBody: text, serviceLabel });
    }
    return { status: response.status, data: parsed ?? {} };
  } catch (error) {
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException)?.name === "TimeoutError" ||
        (error as NodeJS.ErrnoException)?.name === "AbortError") {
      throw new AppError(`Request to ${serviceLabel} timed out after ${timeoutMs}ms.`, { code: "TIMEOUT" });
    }
    throw new AppError(
      `Request to ${serviceLabel} failed: ${sanitizeSensitiveText((error as Error)?.message || String(error))}`,
      { code: "NETWORK_ERROR" },
    );
  }
}

function buildHttpError({
  response,
  parsedBody,
  rawBody,
  serviceLabel,
}: {
  response: Response;
  parsedBody: unknown;
  rawBody: string;
  serviceLabel: string;
}): AppError {
  const detail = extractErrorDetail(parsedBody, rawBody);
  let message: string;
  switch (response.status) {
    case 401: message = `Unauthorized when calling ${serviceLabel}. Verify credentials.`; break;
    case 403: message = `Forbidden when calling ${serviceLabel}. Verify the application has the required permissions.`; break;
    case 429: message = `Rate limit reached when calling ${serviceLabel}. Reduce request volume and retry later.`; break;
    default:
      message = response.status >= 500
        ? `Service error ${response.status} when calling ${serviceLabel}.`
        : `HTTP ${response.status} when calling ${serviceLabel}.`;
  }
  if (detail) message += ` ${detail}`;
  return new AppError(message, { code: `HTTP_${response.status}`, statusCode: response.status });
}

function extractErrorDetail(parsedBody: unknown, rawBody: string): string {
  const candidates = [
    ((parsedBody as Record<string, unknown>)?.errors as unknown[] | undefined)?.[0],
    (parsedBody as Record<string, unknown>)?.error,
    (parsedBody as Record<string, unknown>)?.message,
    typeof rawBody === "string" ? rawBody : "",
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const cleaned = sanitizeSensitiveText(candidate).trim();
    if (cleaned.length > 0) return cleaned.length > 400 ? `${cleaned.slice(0, 400)}...` : cleaned;
  }
  return "";
}

function parseMaybeJson(text: string): unknown {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export function sanitizeSensitiveText(value: unknown): string {
  let text = String(value ?? "");
  text = text.replace(TOKEN_PATTERN, "Bearer [REDACTED]");
  for (const envName of ["SERVICE_API_KEY", "API_KEY"]) {
    const secretValue = process.env[envName];
    if (typeof secretValue === "string" && secretValue.length > 0) {
      text = text.split(secretValue).join("[REDACTED]");
    }
  }
  return text;
}
