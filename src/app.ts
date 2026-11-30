// cmc-agent-tools HTTP API — Express app (shared by local src/server.ts
// and Vercel api/index.ts).
//
// ONE paid endpoint: GET /api/quote?symbol=BTC — a live CoinMarketCap quote,
// $0.005 per call, paid in test USDC on Arc Testnet (chain 5042002) via
// Circle Gateway nanopayments (@circle-fin/x402-batching).
//
// Flow: no payment -> 402 Payment Required (PAYMENT-REQUIRED header with
// the price + GatewayWalletBatched option). Buyer signs an EIP-3009
// authorization and retries with an X-PAYMENT header; the middleware
// verifies via Gateway, settles in batch, and the handler serves the quote.
//
// TESTNET ONLY. No mainnet, no real USDC, no wallet creation here —
// SELLER_ADDRESS is the farming wallet (the designated project wallet).
// Set it in .env to override. No CMC key is committed or required: without
// CMC_API_KEY the client uses CoinMarketCap's keyless public API.

import express, { type Express } from "express";
import { createGatewayMiddleware } from "@circle-fin/x402-batching/server";
import { CmcClient } from "./cmc.js";

const SELLER_ADDRESS =
  process.env.SELLER_ADDRESS ?? "0x6Ff90F36913Cd898254C0BAAE4c15d1FE856a7C0"; // farming wallet
const NETWORKS = (process.env.NETWORKS ?? "eip155:5042002").split(","); // Arc Testnet only
const PRICE_USD = process.env.PRICE_USD ?? "$0.005";

export function createApp(cmc: CmcClient = new CmcClient()): Express {
  const app = express();

  // ---- Gateway x402 middleware (Arc Testnet only) ----
  // IMPORTANT: the SDK defaults to the MAINNET Gateway API
  // (https://gateway-api.circle.com), whose /supported list has no testnet.
  // Testnet needs the explicit testnet facilitator URL — without it the
  // middleware returns 503 "No payment networks available".
  const FACILITATOR_URL =
    process.env.FACILITATOR_URL ?? "https://gateway-api-testnet.circle.com";
  const gateway = createGatewayMiddleware({
    sellerAddress: SELLER_ADDRESS,
    networks: NETWORKS,
    facilitatorUrl: FACILITATOR_URL,
    description:
      "Live CoinMarketCap price quote — $0.005 per call, paid in test USDC on Arc Testnet.",
  })
    .onAfterSettle(async ({ paymentPayload, result }) => {
      const auth = paymentPayload?.payload?.authorization as
        | { value?: string; from?: string; to?: string }
        | undefined;
      console.log(
        `[settle] paid ${auth?.value ?? "?"} USDC from ${auth?.from ?? "?"} ` +
          `-> ${auth?.to ?? "?"} (tx: ${result?.transaction ?? "batched"})`,
      );
    })
    .onVerifyFailure(async ({ error }) => {
      console.log(`[verify-failed] ${error?.message ?? error}`);
    });

  // ---- Free routes ----
  // Note: Vercel rewrites every path to /api/index, so a request can also
  // arrive here with the rewritten path /api/index — serve the descriptor
  // for that path too.
  const descriptor = (_req: express.Request, res: express.Response) => {
    res.json({
      name: "cmc-agent-tools",
      chain: "Arc Testnet (eip155:5042002)",
      price: PRICE_USD,
      paid: "GET /api/quote?symbol=BTC",
      free: ["GET /", "GET /health"],
      tools: [
        "get_price",
        "top_gainers_losers",
        "fear_greed",
        "token_search",
        "market_overview",
      ],
      mcp: "stdio server (src/mcp.ts) — see README",
      docs: "https://github.com/XirGabby/cmc-agent-tools",
    });
  };
  app.get("/", descriptor);
  app.get("/api/index", descriptor);

  app.get("/health", (_req, res) =>
    res.json({ ok: true, chain: "arcTestnet" }),
  );

  // ---- Paid route: live CMC quote, $0.005/call ----
  app.get(
    "/api/quote",
    gateway.require(PRICE_USD),
    async (req, res) => {
      try {
        const symbol = String(req.query.symbol ?? "BTC");
        const convert = String(req.query.convert ?? "USD");
        const quote = await cmc.getPrice(symbol, convert);
        const payment = (
          req as unknown as {
            payment?: { payload?: { authorization?: { from?: string; value?: string } } };
          }
        ).payment;
        res.json({
          quote,
          symbol: quote.symbol,
          convert: convert.toUpperCase(),
          paid: payment
            ? {
                payer: payment.payload?.authorization?.from,
                value: payment.payload?.authorization?.value,
              }
            : null,
          at: new Date().toISOString(),
        });
      } catch (err) {
        res
          .status(502)
          .json({
            error: "price source unavailable",
            detail: String((err as Error)?.message ?? err),
          });
      }
    },
  );

  return app;
}

export const app = createApp();
