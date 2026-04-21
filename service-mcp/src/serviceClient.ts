// TODO: rename this file to <your-service>Client.ts and update the import in mcpServer.ts.

import { requireEnv, requestJson } from "./utils.js";

export interface ServiceClient {
  listItems(args: { filter?: string }): Promise<unknown>;
  // TODO: add a method signature per tool.
}

export function createServiceClientFromEnv(
  { env = process.env as Record<string, string | undefined> }: { env?: Record<string, string | undefined> } = {},
): ServiceClient {
  const apiKey  = requireEnv(env, "SERVICE_API_KEY");
  const baseUrl = (env["SERVICE_BASE_URL"] ?? "https://api.example.com").replace(/\/$/, "");

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
  };

  return {
    // TODO: implement your API methods here.
    async listItems({ filter }: { filter?: string } = {}) {
      const { data } = await requestJson({
        url: `${baseUrl}/items`,
        headers,
        params: filter ? { filter } : undefined,
        serviceLabel: "MyService API",
      });
      return data;
    },
  };
}
