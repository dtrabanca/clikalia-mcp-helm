import { describe, it, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServiceClientFromEnv } from "../src/serviceClient.js";

const TEST_ENV = {
  SERVICE_API_KEY: "test-api-key",
  SERVICE_BASE_URL: "https://api.example.com",
};

function makeFetch(responseBody, status = 200) {
  return mock.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(responseBody),
  }));
}

describe("serviceClient", () => {
  let originalFetch;

  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(()  => { globalThis.fetch = originalFetch; });

  // TODO: add tests for each method in serviceClient.js.
  // Pattern: mock globalThis.fetch, assert the right URL/headers are called,
  // assert the returned data matches expectations.

  describe("listItems", () => {
    it("returns items from the API", async () => {
      globalThis.fetch = makeFetch([{ id: 1, name: "item-1" }]);
      const client = createServiceClientFromEnv({ env: TEST_ENV });
      const result = await client.listItems({});
      assert.ok(Array.isArray(result));
    });

    it("throws when SERVICE_API_KEY is missing", () => {
      assert.throws(
        () => createServiceClientFromEnv({ env: {} }),
        (err) => {
          assert.ok(err.message.includes("SERVICE_API_KEY"));
          return true;
        },
      );
    });
  });
});
