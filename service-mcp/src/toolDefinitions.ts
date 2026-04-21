import type { ToolDefinition } from "./types.js";

// TODO: rename occurrences of "my-service-mcp" and "MyService" to your service name.

export const MCP_SERVER_INFO = {
  name: "my-service-mcp",
  version: "0.1.0",
};

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "list_items",
    description: "List items from MyService.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Optional filter string.",
        },
      },
    },
  },
  // TODO: add more tools here following the same shape.
];
