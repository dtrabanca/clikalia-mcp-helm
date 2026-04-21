import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type Request, type Response, type NextFunction, type Application } from "express";
import { createMcpServer } from "./mcpServer.js";
import { createAuthSetup, describeAuthMode } from "./httpAuth.js";
import { createRequestId } from "./logger.js";
import { sanitizeSensitiveText } from "./utils.js";
import type { HttpConfig, Logger } from "./types.js";

const CLAUDE_WEB_ORIGINS = new Set(["https://claude.ai", "https://claude.com"]);

function buildJsonRpcError(message: string): object {
  return { jsonrpc: "2.0", error: { code: -32603, message }, id: null };
}

function buildAllowedOrigins(config: HttpConfig): Set<string> {
  if (config.authMode !== "oauth") return new Set();
  const origins = new Set(CLAUDE_WEB_ORIGINS);
  try { origins.add(new URL(config.oauth!.claudeRedirectUri).origin); } catch { /* ignore */ }
  return origins;
}

function applyCorsHeaders(req: Request, res: Response, allowedOrigins: Set<string>): boolean {
  const origin = req.header("origin");
  if (!origin || !allowedOrigins.has(origin)) return false;
  res.setHeader("Access-Control-Allow-Origin",   origin);
  res.setHeader("Access-Control-Allow-Headers",  "Authorization, Content-Type, MCP-Protocol-Version");
  res.setHeader("Access-Control-Allow-Methods",  "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, X-Request-Id");
  res.setHeader("Access-Control-Max-Age",        "600");
  const vary = res.getHeader("Vary");
  res.setHeader("Vary", vary ? (String(vary).includes("Origin") ? vary : `${String(vary)}, Origin`) : "Origin");
  return true;
}

function installClaudeCors(app: Application, config: HttpConfig): void {
  const allowedOrigins = buildAllowedOrigins(config);
  if (allowedOrigins.size === 0) return;
  const corsMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    applyCorsHeaders(req, res, allowedOrigins);
    if (req.method === "OPTIONS") { res.status(204).end(); return; }
    next();
  };
  app.use("/mcp",                                     corsMiddleware);
  app.use("/.well-known/oauth-protected-resource/mcp", corsMiddleware);
  app.use("/.well-known/oauth-authorization-server",   corsMiddleware);
}

function attachRequestContext(app: Application, logger: Logger, config: HttpConfig): void {
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = req.header("x-request-id") ?? createRequestId();
    const startedAt = Date.now();
    req.requestId   = requestId;
    res.setHeader("x-request-id", requestId);
    res.on("finish", () => {
      logger.info("http_request_completed", {
        requestId, method: req.method, path: req.path,
        statusCode: res.statusCode, durationMs: Date.now() - startedAt,
        authMode: config.authMode,
      });
    });
    next();
  });
}

async function handleStatelessMcpRequest(req: Request, res: Response, logger: Logger): Promise<void> {
  const requestLogger = logger.child({ requestId: req.requestId, route: "/mcp" });
  const server    = createMcpServer({ logger: requestLogger, requestId: req.requestId, identity: req.identity ?? null });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body as unknown);
  } catch (error) {
    requestLogger.error("mcp_request_failed", { error });
    if (!res.headersSent) res.status(500).json(buildJsonRpcError("Internal server error"));
  } finally {
    try { await transport.close(); await server.close(); } catch (e) {
      requestLogger.warn("mcp_request_close_failed", { error: e });
    }
  }
}

export async function createHttpApp({ config, logger }: { config: HttpConfig; logger: Logger }): Promise<Application> {
  const app       = createMcpExpressApp({ host: config.host }) as Application;
  const authSetup = await createAuthSetup(config, logger);

  attachRequestContext(app, logger, config);
  installClaudeCors(app, config);

  if (config.allowedHosts?.length > 0) {
    const hostGuard = hostHeaderValidation(config.allowedHosts);
    app.use("/mcp",                                      hostGuard);
    app.use("/.well-known/oauth-protected-resource/mcp", hostGuard);
    app.use("/.well-known/oauth-authorization-server",   hostGuard);
  }

  authSetup.install(app);
  app.disable("x-powered-by");
  app.use(express.urlencoded({ extended: false }));

  app.get(["/healthz", "/health"], (_req, res) => {
    res.json({ status: "ok", uptimeSeconds: Math.round(process.uptime()) });
  });
  app.get(["/readyz", "/ready"], (_req, res) => {
    res.json({ status: "ready", auth: describeAuthMode(config), startedAt: config.health.startedAt.toISOString() });
  });

  const mcpMiddlewares = authSetup.middleware ? [authSetup.middleware] : [];
  app.post("/mcp",   ...mcpMiddlewares, async (req: Request, res: Response) => { await handleStatelessMcpRequest(req, res, logger); });
  app.get("/mcp",    ...mcpMiddlewares, (_req: Request, res: Response) => { res.status(405).set("Allow", "POST").json(buildJsonRpcError("Method not allowed.")); });
  app.delete("/mcp", ...mcpMiddlewares, (_req: Request, res: Response) => { res.status(405).set("Allow", "POST").json(buildJsonRpcError("Method not allowed.")); });

  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    logger.error("unhandled_http_error", {
      requestId: req.requestId ?? null, path: req.path,
      error: sanitizeSensitiveText(error instanceof Error ? error.message : String(error)),
    });
    if (!res.headersSent) res.status(500).json({ error: "InternalServerError", message: "Unhandled application error." });
  });

  return app;
}
