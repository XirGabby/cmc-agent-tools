// Tests for the tool handlers + Zod schemas (mocked CMC client).

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CmcClient } from "../src/cmc.js";
import {
  TOOL_DEFS,
  createToolHandlers,
  getPriceSchema,
  tokenSearchSchema,
  topGainersLosersSchema,
} from "../src/tools.js";
import { btcQuoteRaw, mockFetch } from "./cmc.test.js";

const ok = (data: unknown) => ({
  status: { timestamp: "2026-11-30T00:00:00.000Z", error_code: 0 },
  data,
});

function clientFor(routes: Array<[string, { status: number; json: unknown }]>) {
  return new CmcClient({ fetchFn: mockFetch(routes), sleepFn: async () => {} });
}

describe("tool definitions", () => {
  it("exposes exactly the five tools", () => {
    expect(TOOL_DEFS.map((d) => d.name)).toEqual([
      "get_price",
      "top_gainers_losers",
      "fear_greed",
      "token_search",
      "market_overview",
    ]);
  });
});

describe("schemas", () => {
  it("get_price uppercases the symbol and defaults convert to USD", () => {
    const parsed = z.object(getPriceSchema).parse({ symbol: "btc" });
    expect(parsed.symbol).toBe("BTC");
    expect(parsed.convert).toBe("USD");
  });

  it("get_price rejects an empty symbol", () => {
    expect(() => z.object(getPriceSchema).parse({ symbol: "" })).toThrow();
  });

  it("top_gainers_losers defaults limit 10 and $100M floor", () => {
    const parsed = z.object(topGainersLosersSchema).parse({});
    expect(parsed.limit).toBe(10);
    expect(parsed.min_market_cap).toBe(100_000_000);
    expect(() => z.object(topGainersLosersSchema).parse({ limit: 21 })).toThrow();
  });

  it("token_search requires a query", () => {
    expect(() => z.object(tokenSearchSchema).parse({ query: "" })).toThrow();
  });
});

describe("handlers", () => {
  it("get_price returns the quote with the tool name", async () => {
    const h = createToolHandlers(
      clientFor([
        ["/v3/cryptocurrency/quotes/latest", { status: 200, json: ok([btcQuoteRaw]) }],
      ]),
    );
    const out = await h.get_price({ symbol: "BTC" });
    expect(out.tool).toBe("get_price");
    expect(out.price).toBe(59149.61);
    expect(out.percent_change_24h).toBe(0.472);
  });

  it("fear_greed returns value + classification", async () => {
    const h = createToolHandlers(
      clientFor([
        [
          "/v3/fear-and-greed/latest",
          { status: 200, json: ok({ value: 9, value_classification: "Extreme fear" }) },
        ],
      ]),
    );
    const out = await h.fear_greed({});
    expect(out.value).toBe(9);
    expect(out.value_classification).toBe("Extreme fear");
  });

  it("token_search warns when one symbol matches several tokens", async () => {
    const h = createToolHandlers(
      clientFor([
        [
          "/v1/cryptocurrency/map",
          {
            status: 200,
            json: ok([
              { id: 1, name: "Bitcoin", symbol: "BTC", slug: "bitcoin", rank: 1, is_active: 1 },
              { id: 38552, name: "Bitcoin Base", symbol: "BTC", slug: "bitcoin-base", rank: 4821, is_active: 1 },
            ]),
          },
        ],
      ]),
    );
    const out = await h.token_search({ query: "BTC" });
    expect(out.count).toBe(2);
    expect(out.note).toMatch(/disambiguate by id/);
  });

  it("market_overview never reports dominance", async () => {
    const h = createToolHandlers(
      clientFor([
        [
          "/v1/global-metrics/quotes/latest",
          {
            status: 200,
            json: ok({
              btc_dominance: 58.5,
              quote: { USD: { total_market_cap: 1, total_volume_24h: 2 } },
            }),
          },
        ],
      ]),
    );
    const out = await h.market_overview({});
    expect(out).not.toHaveProperty("btc_dominance");
    expect(out.total_market_cap).toBe(1);
  });

  it("handler errors propagate as CmcError (mcp.ts turns them into isError)", async () => {
    const h = createToolHandlers(
      clientFor([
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
    );
    await expect(h.get_price({ symbol: "BTC" })).rejects.toThrow(/1005/);
  });
});
