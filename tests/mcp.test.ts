// Tests for the MCP server over an in-memory transport: the five tools
// are listed, calls return real handler output, and CMC errors surface
// as isError tool results instead of crashing the server.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CmcClient } from "../src/cmc.js";
import { createMcpServer } from "../src/mcp.js";
import { btcQuoteRaw, mockFetch } from "./cmc.test.js";

const ok = (data: unknown) => ({
  status: { timestamp: "2026-11-30T00:00:00.000Z", error_code: 0 },
  data,
});

async function connect(client: CmcClient) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createMcpServer(client);
  await server.connect(serverTransport);
  const mcp = new Client({ name: "test-client", version: "0.0.0" }, {});
  await mcp.connect(clientTransport);
  return { mcp, server };
}

function textOf(result: unknown) {
  const content = (result as { content?: Array<{ type?: string; text?: string }> })
    .content;
  const part = content?.[0];
  return part?.type === "text" ? (part.text ?? "") : "";
}

describe("MCP server", () => {
  it("lists all five tools", async () => {
    const { mcp, server } = await connect(
      new CmcClient({ fetchFn: mockFetch([]), sleepFn: async () => {} }),
    );
    try {
      const tools = await mcp.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([
        "fear_greed",
        "get_price",
        "market_overview",
        "token_search",
        "top_gainers_losers",
      ]);
    } finally {
      await mcp.close();
      await server.close();
    }
  });

  it("get_price returns the live-shape quote as JSON text", async () => {
    const { mcp, server } = await connect(
      new CmcClient({
        fetchFn: mockFetch([
          ["/v3/cryptocurrency/quotes/latest", { status: 200, json: ok([btcQuoteRaw]) }],
        ]),
        sleepFn: async () => {},
      }),
    );
    try {
      const result = await mcp.callTool({ name: "get_price", arguments: { symbol: "BTC" } });
      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(textOf(result));
      expect(parsed.price).toBe(59149.61);
      expect(parsed.tool).toBe("get_price");
    } finally {
      await mcp.close();
      await server.close();
    }
  });

  it("fear_greed works with no arguments", async () => {
    const { mcp, server } = await connect(
      new CmcClient({
        fetchFn: mockFetch([
          [
            "/v3/fear-and-greed/latest",
            { status: 200, json: ok({ value: 9, value_classification: "Extreme fear" }) },
          ],
        ]),
        sleepFn: async () => {},
      }),
    );
    try {
      const result = await mcp.callTool({ name: "fear_greed", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(textOf(result)).value).toBe(9);
    } finally {
      await mcp.close();
      await server.close();
    }
  });

  it("a CMC error becomes an isError result, not a crash", async () => {
    const { mcp, server } = await connect(
      new CmcClient({
        fetchFn: mockFetch([
          [
            "/v3/cryptocurrency/quotes/latest",
            {
              status: 401,
              json: {
                status: { error_code: 1005, error_message: "key required" },
                data: null,
              },
            },
          ],
        ]),
        sleepFn: async () => {},
      }),
    );
    try {
      const result = await mcp.callTool({ name: "get_price", arguments: { symbol: "BTC" } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/1005/);
    } finally {
      await mcp.close();
      await server.close();
    }
  });
});
