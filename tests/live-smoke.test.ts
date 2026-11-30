// ONE gentle live smoke test against the keyless public API.
//
// Calls are spaced ~4s apart and use the client's cache; the whole test
// makes ~6 requests, well under the ~12-15 calls / 2 min that trips the
// anonymous limit (error 1022). If the limit or the network is hit anyway,
// the test SKIPS (not fails) — live availability is not a unit-test
// property. On success it records the real responses to
// tests/live-evidence.json (committed as evidence; no keys involved).
//
// Set CMC_LIVE_SMOKE=0 to skip it entirely.

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CmcClient, CmcError } from "../src/cmc.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("live smoke (keyless public API)", () => {
  it("real data flows end to end", async (ctx) => {
    if (process.env.CMC_LIVE_SMOKE === "0") {
      ctx.skip();
      return;
    }
    const client = new CmcClient();
    const evidence: Record<string, unknown> = {
      recorded_at: new Date().toISOString(),
      base: client.base,
      keyless: client.keyless,
    };
    try {
      evidence.get_price = await client.getPrice("BTC");
      await sleep(4000);
      evidence.fear_greed = await client.getFearGreed();
      await sleep(4000);
      evidence.token_search_BTC = await client.tokenSearch("BTC");
      await sleep(4000);
      evidence.market_overview = await client.marketOverview();
      await sleep(4000);
      // Listings is flaky on the keyless trial service (error 500
      // INTERNAL_SERVER_ERROR, HTTP 200, comes and goes — seen 12:31-12:32
      // WAT). A 500 here is recorded honestly, not faked, and does not
      // fail the smoke test for the other four tools.
      try {
        evidence.top_gainers_losers = await client.topGainersLosers(3);
      } catch (err) {
        evidence.top_gainers_losers = {
          error: String((err as Error)?.message ?? err),
          source: "unavailable-live",
        };
        console.log(`[live-smoke] top_gainers_losers unavailable: ${(evidence.top_gainers_losers as { error: string }).error}`);
      }
    } catch (err) {
      if (
        err instanceof CmcError &&
        (err.isAnonymousLimit ||
          err.httpStatus === 429 ||
          err.code === 0 ||
          err.code >= 500)
      ) {
        console.log(`[live-smoke] skipped: ${err.message}`);
        ctx.skip();
        return;
      }
      throw err;
    }

    // Assertions on the real data (loose — prices move).
    const price = evidence.get_price as { symbol: string; price: number };
    expect(price.symbol).toBe("BTC");
    expect(price.price).toBeGreaterThan(0);
    const fg = evidence.fear_greed as { value: number; value_classification: string };
    expect(fg.value).toBeGreaterThanOrEqual(0);
    expect(fg.value).toBeLessThanOrEqual(100);
    expect(fg.value_classification.length).toBeGreaterThan(0);
    const matches = evidence.token_search_BTC as Array<{ id: number }>;
    expect(matches.length).toBeGreaterThanOrEqual(1);
    expect(matches[0].id).toBe(1); // BTC itself ranks first
    const overview = evidence.market_overview as { total_market_cap: number };
    expect(overview.total_market_cap).toBeGreaterThan(0);
    const gl = evidence.top_gainers_losers as {
      gainers?: Array<{ percent_change_24h: number | null }>;
      losers?: Array<{ percent_change_24h: number | null }>;
      source: string;
      error?: string;
    };
    if (gl.error) {
      console.log(`[live-smoke] top_gainers_losers NOT live-verified: ${gl.error}`);
    } else {
      expect(gl.gainers?.length).toBeGreaterThanOrEqual(1);
      expect(gl.losers?.length).toBeGreaterThanOrEqual(1);
      if (gl.source === "sorted-listings") {
        // Sorted desc/asc: first gainer >= last gainer, first loser <= last loser.
        const g = gl.gainers!.map((x) => x.percent_change_24h ?? 0);
        const l = gl.losers!.map((x) => x.percent_change_24h ?? 0);
        expect(g[0]).toBeGreaterThanOrEqual(g[g.length - 1]);
        expect(l[0]).toBeLessThanOrEqual(l[l.length - 1]);
      }
      console.log(
        `[live-smoke] top_gainers_losers source: ${gl.source} — ` +
          `sorted-listings live-verified: ${gl.source === "sorted-listings"}`,
      );
    }

    const outPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "live-evidence.json",
    );
    writeFileSync(outPath, JSON.stringify(evidence, null, 2) + "\n");
    console.log(`[live-smoke] evidence written to ${outPath}`);
  }, 120_000);
});
