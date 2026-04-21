import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createServiceClientFromEnv } from "./serviceClient.js";
import { MCP_SERVER_INFO, TOOL_DEFINITIONS } from "./toolDefinitions.js";
import { errorToolResult, jsonToolResult } from "./utils.js";
import { hasPermission, requiredRoleFor } from "./permissions.js";
import type { Identity, Logger } from "./types.js";

type ToolHandlers = Record<string, (args: Record<string, unknown>) => Promise<unknown>>;

function createToolHandlers(client: ReturnType<typeof createServiceClientFromEnv>): ToolHandlers {
  return {
    list_items: (args) => client.listItems(args as { filter?: string }),
    // TODO: add a handler for each tool defined in toolDefinitions.ts.
  };
}

interface McpServerOptions {
  env?: Record<string, string | undefined>;
  logger?: Logger | null;
  requestId?: string | null;
  identity?: Identity | null;
}

/**
 * @param opts.env        - process.env or test override
 * @param opts.logger     - structured logger instance
 * @param opts.requestId  - request-scoped ID for log correlation
 * @param opts.identity   - resolved caller identity from httpAuth.ts
 *   When present: { principal, roles, tenantId, objectId, authType }
 *   When null (AUTH_MODE=none): no RBAC is enforced, all tools are visible.
 */
export function createMcpServer(
  { env = process.env as Record<string, string | undefined>, logger = null, requestId: _requestId = null, identity = null }: McpServerOptions = {},
): Server {
  const client       = createServiceClientFromEnv({ env });
  const toolHandlers = createToolHandlers(client);

  const server = new Server(MCP_SERVER_INFO, { capabilities: { tools: {} } });

  // ── ListTools ────────────────────────────────────────────────────────
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (identity?.roles && identity.roles.length > 0) {
      return { tools: TOOL_DEFINITIONS.filter((t) => hasPermission(identity.roles, t.name)) };
    }
    return { tools: TOOL_DEFINITIONS };
  });

  // ── CallTool ─────────────────────────────────────────────────────────
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params?.name as string | undefined;
    const args     = (request.params?.arguments ?? {}) as Record<string, unknown>;

    try {
      if (!toolName || !(toolName in toolHandlers)) {
        throw new Error(`Unknown tool: ${toolName}`);
      }

      if (identity?.roles && identity.roles.length > 0 && !hasPermission(identity.roles, toolName)) {
        const required = requiredRoleFor(toolName);
        logger?.warn("tool_call_forbidden", {
          toolName, principal: identity.principal, roles: identity.roles, requiredRole: required,
        });
        throw new Error(`Forbidden: tool "${toolName}" requires role "${required}".`);
      }

      logger?.info("tool_call_started",   { toolName, principal: identity?.principal ?? null });
      const result = await toolHandlers[toolName](args);
      logger?.info("tool_call_completed", { toolName, principal: identity?.principal ?? null });

      return jsonToolResult(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger?.warn("tool_call_failed", { toolName: toolName ?? null, error: message });
      return errorToolResult(error);
    }
  });

  return server;
}
