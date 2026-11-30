// Tests for the x402 HTTP layer: free routes answer, and /api/quote
// without payment returns 402 with a PAYMENT-REQUIRED header.
// The Circle testnet facilitator's /supported response is mocked with the
// REAL eip155:5042002 kind recorded live 2026-11-30 (USDC on Arc Testnet);
// the CMC client itself is mocked so no CMC call is made here.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CmcClient } from "../src/cmc.js";
import { createApp } from "../src/app.js";
import { btcQuoteRaw, mockFetch } from "./cmc.test.js";

const ok = (data: unknown) => ({
  status: { timestamp: "2026-11-30T00:00:00.000Z", error_code: 0 },
  data,
});

// Real kind from https://gateway-api-testnet.circle.com/v1/x402/supported,
// recorded live 2026-11-30 (12 kinds total; this is the Arc Testnet one).
const ARC_KIND = {
  x402Version: 2,
  scheme: "exact",
  network: "eip155:5042002",
  extra: {
    name: "GatewayWalletBatched",
    version: "1",
    verifyingContract: "0x0077777d7eba4688bdef3e311b846f25870a19b9",
    minValiditySeconds: 604800,
    assets: [
      {
        symbol: "USDC",
        address: "0x3600000000000000000000000000000000000000",
        decimals: 6,
        authorizationVersions: ["1", "2"],
      },
    ],
  },
};

function stubFacilitatorFetch() {
  const realFetch = globalThis.fetch;
  const stub = vi.fn(async (url: string | URL, _init?: unknown) => {
    if (String(url).startsWith("https://gateway-api-testnet.circle.com")) {
      return new Response(JSON.stringify({ kinds: [ARC_KIND] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(url as string);
  });
  globalThis.fetch = stub as typeof fetch;
  return () => {
    globalThis.fetch = realFetch;
  };
}

async function withServer(
  app: ReturnType<typeof createApp>,
  fn: (base: string) => Promise<void>,
) {
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("x402 HTTP API", () => {
  let restoreFetch: () => void;

  beforeEach(() => {
    restoreFetch = stubFacilitatorFetch();
  });
  afterEach(() => {
    restoreFetch();
    vi.unstubAllGlobals();
  });

  it("GET /health returns {ok:true, chain:'arcTestnet'}", async () => {
    const app = createApp(
      new CmcClient({ fetchFn: mockFetch([]), sleepFn: async () => {} }),
    );
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, chain: "arcTestnet" });
    });
  });

  it("GET / describes the paid quote endpoint", async () => {
    const app = createApp(
      new CmcClient({ fetchFn: mockFetch([]), sleepFn: async () => {} }),
    );
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.paid).toBe("GET /api/quote?symbol=BTC");
      expect(body.price).toBe("$0.005");
    });
  });

  it("GET /api/quote without payment -> 402 with PAYMENT-REQUIRED header", async () => {
    const app = createApp(
      new CmcClient({
        fetchFn: mockFetch([
          ["/v3/cryptocurrency/quotes/latest", { status: 200, json: ok([btcQuoteRaw]) }],
        ]),
        sleepFn: async () => {},
      }),
    );
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/quote?symbol=BTC`);
      expect(res.status).toBe(402);
      const header = res.headers.get("payment-required");
      expect(header).toBeTruthy();
      const decoded = JSON.parse(
        Buffer.from(header as string, "base64").toString("utf-8"),
      );
      expect(decoded.x402Version).toBe(2);
      // One requirement per USDC authorization version ("1" and "2").
      expect(decoded.accepts.length).toBeGreaterThanOrEqual(1);
      for (const req of decoded.accepts) {
        expect(req.network).toBe("eip155:5042002");
        expect(req.scheme).toBe("exact");
        expect(req.asset).toContain("0x3600000000000000000000000000000000000000");
        expect(req.amount).toBe("5000"); // $0.005 in 6-decimal USDC
        expect(req.payTo).toBe("0x6Ff90F36913Cd898254C0BAAE4c15d1FE856a7C0");
      }
    });
  });

  it("the paid route never reaches the CMC client without payment", async () => {
    const calls: string[] = [];
    const app = createApp(
      new CmcClient({
        fetchFn: mockFetch(
          [["/v3/cryptocurrency/quotes/latest", { status: 200, json: ok([btcQuoteRaw]) }]],
          calls,
        ),
        sleepFn: async () => {},
      }),
    );
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/quote?symbol=BTC`);
      expect(res.status).toBe(402);
    });
    expect(calls).toHaveLength(0);
  });
});
