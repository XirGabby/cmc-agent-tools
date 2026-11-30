// Tests for the CMC client: parsing of the live response shapes, error
// codes, cache, retry, and the gainers/losers fallback.
// Fixtures use the live shapes recorded 2026-11-30 (BTC price 59149.61,
// 24h change +0.472%; fear/greed value 9 "Extreme fear").

import { describe, expect, it, vi } from "vitest";
import {
  CmcClient,
  CmcError,
  parseQuote,
  parseQuoteList,
} from "../src/cmc.js";

// --- Fixtures (live shapes) ---------------------------------------------

export const btcQuoteRaw = {
  id: 1,
  name: "Bitcoin",
  symbol: "BTC",
  slug: "bitcoin",
  cmc_rank: 1,
  quote: [
    {
      price: 59149.61,
      volume_24h: 12345678901,
      volume_change_24h: 5.5,
      percent_change_1h: 0.1,
      percent_change_24h: 0.472,
      percent_change_7d: -3.2,
      percent_change_30d: -12.1,
      percent_change_60d: -20.0,
      percent_change_90d: -30.5,
      market_cap: 1180000000000,
      fully_diluted_market_cap: 1240000000000,
      market_cap_dominance: 58.5,
      tvl: null,
      last_updated: "2026-11-30T10:00:00.000Z",
    },
  ],
};

const ethQuoteRaw = {
  ...btcQuoteRaw,
  id: 1027,
  name: "Ethereum",
  symbol: "ETH",
  slug: "ethereum",
  cmc_rank: 2,
  quote: [
    {
      ...btcQuoteRaw.quote[0],
      price: 2010.5,
      percent_change_24h: -1.25,
      market_cap: 242000000000,
      last_updated: "2026-11-30T10:00:00.000Z",
    },
  ],
};

function coin(id: number, symbol: string, pct24h: number, mcap: number) {
  return {
    id,
    name: symbol,
    symbol,
    slug: symbol.toLowerCase(),
    cmc_rank: id,
    quote: [
      {
        price: 1.5,
        volume_24h: 1000,
        volume_change_24h: 0,
        percent_change_1h: 0,
        percent_change_24h: pct24h,
        percent_change_7d: 0,
        percent_change_30d: 0,
        percent_change_60d: 0,
        percent_change_90d: 0,
        market_cap: mcap,
        fully_diluted_market_cap: mcap,
        market_cap_dominance: 0,
        last_updated: "2026-11-30T10:00:00.000Z",
      },
    ],
  };
}

/** Minimal fetch stub: route on URL substring -> {status, json}. */
export function mockFetch(
  routes: Array<[string, { status: number; json: unknown }]>,
  calls: string[] = [],
) {
  return (async (url: string) => {
    calls.push(url);
    for (const [needle, resp] of routes) {
      if (url.includes(needle)) {
        return new Response(JSON.stringify(resp.json), {
          status: resp.status,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return new Response(JSON.stringify({ status: { error_code: 404 } }), {
      status: 404,
    });
  }) as typeof fetch;
}

const ok = (data: unknown) => ({
  status: { timestamp: "2026-11-30T00:00:00.000Z", error_code: 0 },
  data,
});
const cmcErr = (code: number, msg: string) => ({
  status: { timestamp: "2026-11-30T00:00:00.000Z", error_code: code, error_message: msg },
  data: null,
});

// --- Parsing -------------------------------------------------------------

describe("parseQuote", () => {
  it("parses quote[0] from the live /v3 shape (quote is a LIST)", () => {
    const q = parseQuote(btcQuoteRaw);
    expect(q.price).toBe(59149.61);
    expect(q.percent_change_24h).toBe(0.472);
    expect(q.market_cap).toBe(1180000000000);
    expect(q.symbol).toBe("BTC");
    expect(q.cmc_rank).toBe(1);
  });

  it("handles an empty quote list without throwing", () => {
    const q = parseQuote({ ...btcQuoteRaw, quote: [] });
    expect(q.price).toBe(0);
    expect(q.percent_change_24h).toBeNull();
  });

  it("parseQuoteList maps an array", () => {
    expect(parseQuoteList([btcQuoteRaw, ethQuoteRaw]).map((q) => q.symbol)).toEqual([
      "BTC",
      "ETH",
    ]);
    expect(parseQuoteList("nope")).toEqual([]);
  });
});

// --- Client ---------------------------------------------------------------

describe("CmcClient.getPrice", () => {
  it("returns the parsed quote for BTC (data is an ARRAY)", async () => {
    const client = new CmcClient({
      fetchFn: mockFetch([
        ["/v3/cryptocurrency/quotes/latest", { status: 200, json: ok([btcQuoteRaw]) }],
      ]),
      sleepFn: async () => {},
    });
    const q = await client.getPrice("btc");
    expect(q.symbol).toBe("BTC");
    expect(q.price).toBe(59149.61);
  });

  it("throws a clear 404 when the symbol has no quote", async () => {
    const client = new CmcClient({
      fetchFn: mockFetch([
        ["/v3/cryptocurrency/quotes/latest", { status: 200, json: ok([]) }],
      ]),
      sleepFn: async () => {},
    });
    await expect(client.getPrice("NOPE")).rejects.toThrow(/no quote found for symbol NOPE/);
  });

  it("caches quotes for 30s (second call makes no fetch)", async () => {
    const calls: string[] = [];
    const client = new CmcClient({
      fetchFn: mockFetch(
        [["/v3/cryptocurrency/quotes/latest", { status: 200, json: ok([btcQuoteRaw]) }]],
        calls,
      ),
      sleepFn: async () => {},
    });
    await client.getPrice("BTC");
    await client.getPrice("BTC");
    expect(calls).toHaveLength(1);
    expect(client.cacheSize()).toBe(1);
  });
});

describe("CmcClient error handling", () => {
  it("1005 names the key requirement", async () => {
    const client = new CmcClient({
      fetchFn: mockFetch([
        [
          "/v3/cryptocurrency/quotes/latest",
          { status: 401, json: cmcErr(1005, "Your API Key is invalid.") },
        ],
      ]),
      sleepFn: async () => {},
    });
    let err: CmcError | undefined;
    try {
      await client.getPrice("BTC");
    } catch (e) {
      err = e as CmcError;
    }
    expect(err).toBeInstanceOf(CmcError);
    expect(err?.code).toBe(1005);
    expect(err?.isKeyRequired).toBe(true);
    expect(err?.message).toMatch(/keyless public API/);
  });

  it("1006 names the plan problem and does NOT retry", async () => {
    const calls: string[] = [];
    const client = new CmcClient({
      fetchFn: mockFetch(
        [
          [
            "/v3/cryptocurrency/quotes/latest",
            { status: 403, json: cmcErr(1006, "Your current plan does not support this endpoint.") },
          ],
        ],
        calls,
      ),
      sleepFn: async () => {},
    });
    let err: CmcError | undefined;
    try {
      await client.getPrice("BTC");
    } catch (e) {
      err = e as CmcError;
    }
    expect(err?.code).toBe(1006);
    expect(err?.isPlanNotAuthorized).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("1022 retries with backoff then succeeds", async () => {
    let n = 0;
    const fetchFn = (async () => {
      n += 1;
      if (n <= 2) {
        return new Response(JSON.stringify(cmcErr(1022, "reached the limit for anonymous access")), {
          status: 429,
        });
      }
      return new Response(JSON.stringify(ok([btcQuoteRaw])), { status: 200 });
    }) as typeof fetch;
    const sleeps: number[] = [];
    const client = new CmcClient({
      fetchFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    const q = await client.getPrice("BTC");
    expect(q.price).toBe(59149.61);
    expect(n).toBe(3);
    expect(sleeps).toEqual([1000, 2000]); // exponential backoff
  });

  it("tolerates error_code as a STRING (keyless API returns \"0\"/\"500\")", async () => {
    const client = new CmcClient({
      fetchFn: mockFetch([
        [
          "/v3/cryptocurrency/quotes/latest",
          { status: 200, json: { status: { error_code: "0" }, data: [btcQuoteRaw] } },
        ],
      ]),
      sleepFn: async () => {},
    });
    expect((await client.getPrice("BTC")).price).toBe(59149.61);

    const failing = new CmcClient({
      fetchFn: mockFetch([
        [
          "/v3/cryptocurrency/quotes/latest",
          {
            status: 200,
            json: { status: { error_code: "500", error_message: "INTERNAL_SERVER_ERROR" }, data: null },
          },
        ],
      ]),
      sleepFn: async () => {},
      maxRetries: 0,
    });
    let err: CmcError | undefined;
    try {
      await failing.getPrice("BTC");
    } catch (e) {
      err = e as CmcError;
    }
    expect(err?.code).toBe(500);
  });

  it("1022 still throws after max retries", async () => {
    const client = new CmcClient({
      fetchFn: mockFetch([
        ["/v3/cryptocurrency/quotes/latest", { status: 429, json: cmcErr(1022, "limit") }],
      ]),
      sleepFn: async () => {},
      maxRetries: 1,
    });
    let err: CmcError | undefined;
    try {
      await client.getPrice("BTC");
    } catch (e) {
      err = e as CmcError;
    }
    expect(err?.code).toBe(1022);
    expect(err?.isAnonymousLimit).toBe(true);
    expect(err?.message).toMatch(/~90s/);
  });
});

describe("CmcClient.getFearGreed", () => {
  it("parses the live shape {data:{value:9, value_classification:'Extreme fear'}}", async () => {
    const client = new CmcClient({
      fetchFn: mockFetch([
        [
          "/v3/fear-and-greed/latest",
          { status: 200, json: ok({ value: 9, value_classification: "Extreme fear" }) },
        ],
      ]),
      sleepFn: async () => {},
    });
    const fg = await client.getFearGreed();
    expect(fg.value).toBe(9);
    expect(fg.value_classification).toBe("Extreme fear");
  });
});

describe("CmcClient.tokenSearch", () => {
  it("returns the RANKED list — BTC matches several tokens, caller disambiguates by id", async () => {
    const matches = [
      { id: 1, name: "Bitcoin", symbol: "BTC", slug: "bitcoin", rank: 1, is_active: 1 },
      { id: 38552, name: "Bitcoin Base", symbol: "BTC", slug: "bitcoin-base", rank: 4821, is_active: 1 },
    ];
    const client = new CmcClient({
      fetchFn: mockFetch([
        ["/v1/cryptocurrency/map", { status: 200, json: ok(matches) }],
      ]),
      sleepFn: async () => {},
    });
    const out = await client.tokenSearch("BTC");
    expect(out).toHaveLength(2);
    expect(out[0].id).toBe(1);
    expect(out[1].id).toBe(38552);
    expect(out[1].name).toBe("Bitcoin Base");
  });
});

describe("CmcClient.marketOverview", () => {
  it("uses ONLY data.quote.USD — top-level dominance fields never leak", async () => {
    const client = new CmcClient({
      fetchFn: mockFetch([
        [
          "/v1/global-metrics/quotes/latest",
          {
            status: 200,
            json: ok({
              btc_dominance: 58.5,
              eth_dominance: 12.1,
              quote: {
                USD: {
                  total_market_cap: 2000000000000,
                  total_volume_24h: 80000000000,
                  altcoin_market_cap: 800000000000,
                  altcoin_volume_24h: 40000000000,
                  defi_volume_24h: 5000000000,
                  defi_market_cap: 100000000000,
                  stablecoin_volume_24h: 60000000000,
                  stablecoin_market_cap: 300000000000,
                  derivatives_volume_24h: 100000000000,
                  last_updated: "2026-11-30T10:00:00.000Z",
                },
              },
            }),
          },
        ],
      ]),
      sleepFn: async () => {},
    });
    const out = await client.marketOverview();
    expect(out.total_market_cap).toBe(2000000000000);
    expect(out.defi_market_cap).toBe(100000000000);
    expect(out).not.toHaveProperty("btc_dominance");
    expect(out).not.toHaveProperty("eth_dominance");
  });
});

describe("CmcClient.topGainersLosers", () => {
  it("uses the sorted listings endpoints (desc + asc)", async () => {
    const calls: string[] = [];
    const client = new CmcClient({
      fetchFn: mockFetch(
        [
          ["sort_dir=desc", { status: 200, json: ok([coin(1, "AAA", 25, 5e8), coin(2, "BBB", 18, 5e8)]) }],
          ["sort_dir=asc", { status: 200, json: ok([coin(3, "CCC", -20, 5e8), coin(4, "DDD", -15, 5e8)]) }],
        ],
        calls,
      ),
      sleepFn: async () => {},
    });
    const r = await client.topGainersLosers(2);
    expect(r.source).toBe("sorted-listings");
    expect(r.gainers.map((g) => g.symbol)).toEqual(["AAA", "BBB"]);
    expect(r.losers.map((g) => g.symbol)).toEqual(["CCC", "DDD"]);
    expect(calls.some((u) => u.includes("market_cap_min=100000000"))).toBe(true);
  });

  it("falls back to deriving from ONE unsorted call when sort is rejected", async () => {
    const calls: string[] = [];
    const fetchFn = mockFetch(
      [
        ["sort_dir=desc", { status: 400, json: cmcErr(400, "sort not supported") }],
        ["sort_dir=asc", { status: 400, json: cmcErr(400, "sort not supported") }],
        [
          "/v3/cryptocurrency/listings/latest",
          {
            status: 200,
            json: ok([
              coin(1, "AAA", 25, 5e8),
              coin(2, "BBB", -20, 5e8),
              coin(3, "CCC", 5, 5e8),
              coin(4, "DDD", -3, 5e8),
            ]),
          },
        ],
      ],
      calls,
    );
    // mockFetch matches first needle hit; the unsorted URL also contains
    // no sort_dir, so route order matters — the listings route above is the
    // fallback. Use a client with a fetch that distinguishes properly:
    const client = new CmcClient({ fetchFn, sleepFn: async () => {} });
    const r = await client.topGainersLosers(2);
    expect(r.source).toBe("unsorted-listings-derived");
    expect(r.gainers.map((g) => g.symbol)).toEqual(["AAA", "CCC"]);
    expect(r.losers.map((g) => g.symbol)).toEqual(["BBB", "DDD"]);
    expect(calls.filter((u) => !u.includes("sort_dir")).length).toBe(1);
  });

  it("tops up a SHORT sorted side from one unsorted call (live asc quirk)", async () => {
    const calls: string[] = [];
    const client = new CmcClient({
      fetchFn: mockFetch(
        [
          ["sort_dir=desc", { status: 200, json: ok([coin(1, "AAA", 25, 5e8), coin(2, "BBB", 18, 5e8)]) }],
          ["sort_dir=asc", { status: 200, json: ok([coin(3, "CCC", -20, 5e8)]) }],
          [
            "/v3/cryptocurrency/listings/latest",
            {
              status: 200,
              json: ok([
                coin(1, "AAA", 25, 5e8),
                coin(2, "BBB", 18, 5e8),
                coin(3, "CCC", -20, 5e8),
                coin(4, "DDD", -15, 5e8),
                coin(5, "EEE", 2, 5e8),
              ]),
            },
          ],
        ],
        calls,
      ),
      sleepFn: async () => {},
    });
    const r = await client.topGainersLosers(2);
    expect(r.source).toBe("sorted-listings+derived-topup");
    expect(r.gainers.map((g) => g.symbol)).toEqual(["AAA", "BBB"]);
    // Losers: real asc item first, topped up from the unsorted call.
    expect(r.losers.map((g) => g.symbol)).toEqual(["CCC", "DDD"]);
    expect(calls.filter((u) => !u.includes("sort_dir")).length).toBe(1);
  });

  it("does NOT fall back on the anonymous limit (saves calls)", async () => {
    const calls: string[] = [];
    const client = new CmcClient({
      fetchFn: mockFetch(
        [
          ["listings/latest", { status: 429, json: cmcErr(1022, "limit") }],
        ],
        calls,
      ),
      sleepFn: async () => {},
      maxRetries: 0,
    });
    let err: CmcError | undefined;
    try {
      await client.topGainersLosers(2);
    } catch (e) {
      err = e as CmcError;
    }
    expect(err?.code).toBe(1022);
    // Two sorted attempts (desc + asc), zero unsorted fallback calls.
    expect(calls).toHaveLength(2);
  });
});

describe("CmcClient base selection", () => {
  it("uses the keyless base without a key, keyed base with one", () => {
    expect(new CmcClient({ fetchFn: mockFetch([]) }).base).toContain("/public-api");
    expect(
      new CmcClient({ apiKey: "k", fetchFn: mockFetch([]) }).base,
    ).toBe("https://pro-api.coinmarketcap.com");
  });

  it("sends X-CMC_PRO_API_KEY only when keyed", async () => {
    const seen: Record<string, string>[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push(Object(init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify(ok([btcQuoteRaw])), { status: 200 });
    }) as typeof fetch;
    await new CmcClient({ apiKey: "secret", fetchFn, sleepFn: async () => {} }).getPrice("BTC");
    expect(seen[0]["X-CMC_PRO_API_KEY"]).toBe("secret");
    await new CmcClient({ fetchFn, sleepFn: async () => {} }).getPrice("ETH");
    expect(seen[1]["X-CMC_PRO_API_KEY"]).toBeUndefined();
  });
});

describe("fixtures", () => {
  it("vitest is wired up", () => {
    expect(vi.isMockFunction(vi.fn())).toBe(true);
  });
});
