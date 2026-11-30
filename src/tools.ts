// Zod schemas + handlers for the five MCP tools.
// Handlers are pure functions of a CmcClient so they can be tested without
// MCP transport; src/mcp.ts wires them into the MCP server.

import { z } from "zod";
import { CmcClient, CmcError } from "./cmc.js";

export const getPriceSchema = {
  symbol: z
    .string()
    .min(1, "symbol is required")
    .max(12)
    .transform((s) => s.trim().toUpperCase())
    .describe("Cryptocurrency symbol, e.g. BTC"),
  convert: z
    .string()
    .min(1)
    .max(8)
    .default("USD")
    .transform((s) => s.trim().toUpperCase())
    .describe("Fiat currency to convert to, e.g. USD"),
};

export const topGainersLosersSchema = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(10)
    .describe("How many gainers and losers to return (1-20)"),
  convert: z
    .string()
    .min(1)
    .max(8)
    .default("USD")
    .transform((s) => s.trim().toUpperCase())
    .describe("Fiat currency to convert to, e.g. USD"),
  min_market_cap: z
    .number()
    .int()
    .min(0)
    .default(100_000_000)
    .describe(
      "Minimum market cap in USD (default $100M) so results are not microcap noise",
    ),
};

export const fearGreedSchema = {};

export const tokenSearchSchema = {
  query: z
    .string()
    .min(1, "query is required")
    .max(64)
    .describe(
      "Symbol to look up, e.g. BTC. Note: one symbol can match several tokens — results are ranked, disambiguate by id.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("Maximum matches to return (1-50)"),
};

export const marketOverviewSchema = {
  convert: z
    .string()
    .min(1)
    .max(8)
    .default("USD")
    .transform((s) => s.trim().toUpperCase())
    .describe("Fiat currency to convert to, e.g. USD"),
};

export const TOOL_DEFS = [
  {
    name: "get_price",
    description:
      "Live price, 24h/7d change, market cap and volume for a cryptocurrency symbol (CoinMarketCap /v3/cryptocurrency/quotes/latest).",
    inputSchema: getPriceSchema,
  },
  {
    name: "top_gainers_losers",
    description:
      "Top gainers and losers over 24h among large-cap cryptocurrencies (market cap >= $100M by default). Uses sorted /v3/cryptocurrency/listings/latest — the dedicated gainers-losers endpoint needs a paid Startup+ plan.",
    inputSchema: topGainersLosersSchema,
  },
  {
    name: "fear_greed",
    description:
      "Current Crypto Fear & Greed index value and classification (CoinMarketCap /v3/fear-and-greed/latest).",
    inputSchema: fearGreedSchema,
  },
  {
    name: "token_search",
    description:
      "Match a symbol to CoinMarketCap token(s) with id, name, slug, rank and active status (/v1/cryptocurrency/map). One symbol can match several tokens — disambiguate by id.",
    inputSchema: tokenSearchSchema,
  },
  {
    name: "market_overview",
    description:
      "Global crypto market overview: total market cap, 24h volume, altcoin/DeFi/stablecoin splits (CoinMarketCap /v1/global-metrics/quotes/latest, quote.USD fields only).",
    inputSchema: marketOverviewSchema,
  },
] as const;

export type ToolName = (typeof TOOL_DEFS)[number]["name"];

/** Handlers: each returns a plain JSON-serializable object. */
export function createToolHandlers(client: CmcClient) {
  return {
    async get_price(args: { symbol: string; convert?: string }) {
      const quote = await client.getPrice(args.symbol, args.convert ?? "USD");
      return { tool: "get_price", ...quote, source: "coinmarketcap" };
    },

    async top_gainers_losers(args: {
      limit?: number;
      convert?: string;
      min_market_cap?: number;
    }) {
      const r = await client.topGainersLosers(
        args.limit ?? 10,
        args.convert ?? "USD",
        args.min_market_cap ?? 100_000_000,
      );
      return {
        tool: "top_gainers_losers",
        gainers: r.gainers,
        losers: r.losers,
        source: r.source,
        note:
          r.source === "unsorted-listings-derived"
            ? "Sorted listings were rejected by CMC; gainers/losers derived from one unsorted listings call, sorted in code."
            : r.source === "sorted-listings+derived-topup"
              ? "Sorted listings returned a short list on one side; the short side was topped up from one unsorted listings call, sorted in code."
              : r.source === "sorted-listings-partial"
                ? "Sorted listings returned a short list and the top-up call also failed — this is the real (short) sorted data, not padded."
                : "Sorted /v3/cryptocurrency/listings/latest (market-cap floor applied).",
      };
    },

    async fear_greed(_args: Record<string, never>) {
      const fg = await client.getFearGreed();
      return { tool: "fear_greed", ...fg, source: "coinmarketcap" };
    },

    async token_search(args: { query: string; limit?: number }) {
      const matches = await client.tokenSearch(args.query, args.limit ?? 10);
      return {
        tool: "token_search",
        query: args.query.trim().toUpperCase(),
        matches,
        count: matches.length,
        note:
          matches.length > 1
            ? "Multiple tokens share this symbol — disambiguate by id (e.g. BTC is id 1; id 38552 is 'Bitcoin Base')."
            : undefined,
      };
    },

    async market_overview(args: { convert?: string }) {
      const overview = await client.marketOverview(args.convert ?? "USD");
      return {
        tool: "market_overview",
        ...overview,
        source: "coinmarketcap",
        note: "quote.USD fields only — BTC/ETH dominance is not reported from this endpoint.",
      };
    },
  };
}

export type ToolHandlers = ReturnType<typeof createToolHandlers>;

/** Format a handler error as a tool result string (never throws). */
export function toolErrorText(err: unknown): string {
  if (err instanceof CmcError) {
    return JSON.stringify({ error: err.message, code: err.code }, null, 2);
  }
  return JSON.stringify(
    { error: String((err as Error)?.message ?? err) },
    null,
    2,
  );
}
