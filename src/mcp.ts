// MCP server (stdio transport) — registers the five tools from src/tools.ts.
// Run: `npm run dev` (tsx src/mcp.ts) or `npm start` (node dist/mcp.js).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CmcClient } from "./cmc.js";
import {
  createToolHandlers,
  fearGreedSchema,
  getPriceSchema,
  marketOverviewSchema,
  tokenSearchSchema,
  toolErrorText,
  topGainersLosersSchema,
} from "./tools.js";

export function createMcpServer(client: CmcClient = new CmcClient()) {
  const server = new McpServer({
    name: "cmc-agent-tools",
    version: "0.1.0",
  });
  const handlers = createToolHandlers(client);

  const text = (result: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
  });
  const textError = (err: unknown) => ({
    content: [{ type: "text" as const, text: toolErrorText(err) }],
    isError: true,
  });

  server.registerTool(
    "get_price",
    {
      description:
        "Live price, 24h/7d change, market cap and volume for a cryptocurrency symbol (CoinMarketCap /v3/cryptocurrency/quotes/latest).",
      inputSchema: getPriceSchema,
    },
    async (args) => {
      try {
        return text(await handlers.get_price(args));
      } catch (err) {
        return textError(err);
      }
    },
  );

  server.registerTool(
    "top_gainers_losers",
    {
      description:
        "Top gainers and losers over 24h among large-cap cryptocurrencies (market cap >= $100M by default). Uses sorted /v3/cryptocurrency/listings/latest — the dedicated gainers-losers endpoint needs a paid Startup+ plan.",
      inputSchema: topGainersLosersSchema,
    },
    async (args) => {
      try {
        return text(await handlers.top_gainers_losers(args));
      } catch (err) {
        return textError(err);
      }
    },
  );

  server.registerTool(
    "fear_greed",
    {
      description:
        "Current Crypto Fear & Greed index value and classification (CoinMarketCap /v3/fear-and-greed/latest).",
      inputSchema: fearGreedSchema,
    },
    async (args) => {
      try {
        return text(await handlers.fear_greed(args));
      } catch (err) {
        return textError(err);
      }
    },
  );

  server.registerTool(
    "token_search",
    {
      description:
        "Match a symbol to CoinMarketCap token(s) with id, name, slug, rank and active status (/v1/cryptocurrency/map). One symbol can match several tokens — disambiguate by id.",
      inputSchema: tokenSearchSchema,
    },
    async (args) => {
      try {
        return text(await handlers.token_search(args));
      } catch (err) {
        return textError(err);
      }
    },
  );

  server.registerTool(
    "market_overview",
    {
      description:
        "Global crypto market overview: total market cap, 24h volume, altcoin/DeFi/stablecoin splits (CoinMarketCap /v1/global-metrics/quotes/latest, quote.USD fields only).",
      inputSchema: marketOverviewSchema,
    },
    async (args) => {
      try {
        return text(await handlers.market_overview(args));
      } catch (err) {
        return textError(err);
      }
    },
  );

  return server;
}

async function main() {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  console.error("[cmc-agent-tools] MCP server running on stdio");
}

const isMain =
  process.argv[1] != null &&
  (process.argv[1].endsWith("/mcp.ts") ||
    process.argv[1].endsWith("/mcp.js"));
if (isMain) {
  main().catch((err) => {
    console.error("[cmc-agent-tools] fatal:", err);
    process.exit(1);
  });
}
