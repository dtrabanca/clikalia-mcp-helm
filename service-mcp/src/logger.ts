import { randomUUID } from "node:crypto";
import type { Logger } from "./types.js";
import { sanitizeSensitiveText } from "./utils.js";

const LOG_LEVELS = new Map([["debug", 10], ["info", 20], ["warn", 30], ["error", 40]]);

function normalizeLevel(value: unknown): string {
  const level = String(value ?? "info").trim().toLowerCase();
  return LOG_LEVELS.has(level) ? level : "info";
}

function serializeError(error: unknown): unknown {
  if (!(error instanceof Error)) return sanitizeSensitiveText(String(error));
  return {
    name: error.name,
    message: sanitizeSensitiveText(error.message),
    stack: sanitizeSensitiveText(error.stack ?? error.message),
  };
}

export function createLogger(baseFields: Record<string, unknown> = {}): Logger {
  const minimumLevel = LOG_LEVELS.get(normalizeLevel(process.env.LOG_LEVEL)) ?? 20;

  function emit(level: string, message: string, fields: Record<string, unknown> = {}): void {
    const numericLevel = LOG_LEVELS.get(level) ?? 20;
    if (numericLevel < minimumLevel) return;

    const payload: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      message: sanitizeSensitiveText(message),
      ...baseFields,
      ...fields,
    };

    if (payload["error"] instanceof Error) payload["error"] = serializeError(payload["error"]);
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  return {
    child(fields: Record<string, unknown> = {}): Logger { return createLogger({ ...baseFields, ...fields }); },
    debug(message: string, fields?: Record<string, unknown>): void { emit("debug", message, fields); },
    info(message:  string, fields?: Record<string, unknown>): void { emit("info",  message, fields); },
    warn(message:  string, fields?: Record<string, unknown>): void { emit("warn",  message, fields); },
    error(message: string, fields?: Record<string, unknown>): void { emit("error", message, fields); },
  };
}

export function createRequestId(): string {
  return randomUUID();
}
