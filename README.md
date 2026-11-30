# cmc-agent-tools

An MCP server + x402 pay-per-call micro-API that puts live CoinMarketCap market data in front of any LLM agent.

Built for the **Build with CMC API Hackathon, Round 2** — **AI Agents and Automation** track.

## What it does

- **MCP server** (`src/mcp.ts`, stdio transport — works in Claude Desktop and any MCP client): five tools backed by live CoinMarketCap data.
- **x402 HTTP endpoint** (`GET /api/quote?symbol=BTC`): any agent can pay $0.005 in USDC per call for a live price quote — no account, no key, just pay and get the data. Paid in test USDC on Arc Testnet via Circle Gateway.

## MCP tools

| Tool | What it returns | CoinMarketCap endpoint |
| --- | --- | --- |
| `get_price` | Live price, 24h/7d change, market cap, volume for a symbol | `GET /v3/cryptocurrency/quotes/latest` |
| `top_gainers_losers` | Top gainers and losers over 24h, large-cap only | `GET /v3/cryptocurrency/listings/latest` with `sort=percent_change_24h` + a market-cap floor (the dedicated `/v1/cryptocurrency/trending/gainers-losers` needs a paid Startup+ plan, so the sorted-listings route is the free-tier equivalent) |
| `fear_greed` | Fear & Greed index value and classification | `GET /v3/fear-and-greed/latest` |
| `token_search` | Match a symbol to CMC id(s), with metadata — one symbol can match several tokens, results are ranked, disambiguate by id | `GET /v1/cryptocurrency/map` |
| `market_overview` | Total market cap, 24h volume, altcoin/DeFi/stablecoin splits | `GET /v1/global-metrics/quotes/latest` (quote.USD fields only — BTC/ETH dominance is NOT reported from this endpoint) |

Two API surfaces, one client (`src/cmc.ts`): with `CMC_API_KEY` the client talks to
`https://pro-api.coinmarketcap.com` (header `X-CMC_PRO_API_KEY`); without
it, the same paths on `https://pro-api.coinmarketcap.com/public-api`
(keyless, no header, shared anonymous rate limit). Note the `/v1`
endpoints above are deprecated in CMC's current OpenAPI (v3.0.3) — the
canonical paths are `/v3`/`/v2` where they exist, and the client uses
those. `/v2/cryptocurrency/info` is deliberately NOT used: it 500'd 3× live.

## Live evidence

Recorded 2026-11-30 ~12:40 WAT against the **keyless** public API
(`tests/live-evidence.json`, full responses; `tests/live-smoke.test.ts`
reproduces them). No key was used or committed anywhere.

`get_price` BTC:

```json
{
  "id": 1, "name": "Bitcoin", "symbol": "BTC", "slug": "bitcoin", "cmc_rank": 1,
  "price": 59323.44742631959,
  "volume_24h": 25003746818.131245,
  "percent_change_1h": -0.407953708643,
  "percent_change_24h": 1.046088471576,
  "percent_change_7d": -3.145997610234,
  "market_cap": 1193464666064.1406,
  "market_cap_dominance": 58.4829,
  "last_updated": "2026-11-30T12:39:05.000Z"
}
```

`fear_greed`:

```json
{ "value": 9, "value_classification": "Extreme fear" }
```

`token_search` BTC — 14 matches; the first three show why you disambiguate by id:

```json
[
  { "id": 1,     "name": "Bitcoin",               "symbol": "BTC", "rank": 1 },
  { "id": 38552, "name": "Bitcoin Base",          "symbol": "BTC", "rank": 4821 },
  { "id": 38692, "name": "Bitcoin Second Chance", "symbol": "BTC", "rank": null }
]
```

`market_overview` (quote.USD only):

```json
{
  "total_market_cap": 2040149632187.4783,
  "total_volume_24h": 58326465989.68,
  "altcoin_market_cap": 846480668898.4974,
  "defi_market_cap": 60362189340.937675,
  "stablecoin_market_cap": 266445024316.04767,
  "derivatives_volume_24h": 604373707040.0765
}
```

`top_gainers_losers` (limit 3, market-cap floor $100M) — **sorted-listings
verified live, including the top-up path** (`source:
"sorted-listings+derived-topup"`: the asc call returned only WLFI, the
other two losers were topped up from one unsorted listings call):

```json
{
  "gainers": [
    { "symbol": "EVAA", "percent_change_24h": 302.47 },
    { "symbol": "RAIN", "percent_change_24h": 41.37 },
    { "symbol": "JST",  "percent_change_24h": 7.86 }
  ],
  "losers": [
    { "symbol": "WLFI", "percent_change_24h": -19.83 },
    { "symbol": "FF",   "percent_change_24h": -15.03 },
    { "symbol": "KITE", "percent_change_24h": -11.44 }
  ]
}
```

x402: the testnet facilitator is live and lists Arc Testnet —
`GET https://gateway-api-testnet.circle.com/v1/x402/supported` returns 12
kinds including `eip155:5042002 | exact | GatewayWalletBatched | USDC`
(verified 2026-11-30). `GET /api/quote?symbol=BTC` without payment returns
HTTP 402 with a `PAYMENT-REQUIRED` header (x402 v2, amount `5000` = $0.005
in 6-decimal USDC, payee the farming wallet) — covered by
`tests/x402.test.ts` with the real facilitator kind mocked in.

### Known live quirks (all handled in code, none papered over)

- **The keyless trial service 500s intermittently**: HTTP 200 with
  `{"status": {"error_code": "500", "error_message": "INTERNAL_SERVER_ERROR"}}`
  and `data: null` — seen on fear/greed, quotes, and listings between
  12:29–12:39 WAT on 2026-11-30, interspersed with healthy responses
  (the 12:34 smoke run passed end to end). Note `error_code` is
  a **string** (`"0"`/`"500"`), not a number. The client coerces it,
  retries 500s with exponential backoff, and surfaces a clear error
  instead of fake data.
- **Sorted-listings asc returns a short list**: `sort_dir=asc` succeeded
  but returned 1 item for `limit=100` (three runs: 12:31, 12:34, 12:40 WAT) while
  `desc` returned a full page. The client tops up the short side from one
  unsorted listings call, sorted in code (`source:
  "sorted-listings+derived-topup"`); if that call also fails it returns
  the short real list as `"sorted-listings-partial"`.
- **Anonymous limit**: ~12–15 calls in ~2 min trips error `1022`
  ("reached the limit for anonymous access"), recovering after ~90s idle.
  Mitigated with an in-memory cache (quotes 30s, fear/greed 15 min) and
  backoff on 429/1022. Error codes 1005 (key required), 1006 (plan not
  authorized), 1022, 429 and 400 all produce plain-language messages.

## Setup

```sh
npm install
cp .env.example .env   # optional: set CMC_API_KEY for the keyed endpoints
npm run dev            # run the MCP server (stdio)
npm run dev:api        # run the x402 HTTP API locally on :3000
npm test               # unit tests (mocked CMC responses) + one gentle live smoke test
npm run build
```

Without `CMC_API_KEY` the client uses CoinMarketCap's keyless public data API
(limited subset, rate-limited). With a key it uses the keyed base with the
`X-CMC_PRO_API_KEY` header. **Never commit a key** — production keys live in
Vercel environment variables only.

Claude Desktop config (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "cmc-agent-tools": {
      "command": "node",
      "args": ["/path/to/cmc-agent-tools/dist/mcp.js"]
    }
  }
}
```

## x402 endpoint

`GET /api/quote?symbol=BTC` (optional `&convert=USD`).

- No payment: returns HTTP 402 with the payment terms ($0.005 USDC on Arc Testnet).
- With a valid x402 payment: returns the live quote from
  `/v3/cryptocurrency/quotes/latest` (keyless equivalent when no key is
  configured).
- `GET /` describes the service; `GET /health` returns
  `{"ok": true, "chain": "arcTestnet"}`.

The end-to-end **paid** flow (buyer signs an EIP-3009 authorization and
settles) has NOT been tested live — it needs a funded Arc testnet wallet,
and the Arc testnet faucet needs a human reCAPTCHA. The verified bar is
the 402 path + the facilitator `/supported` liveness check above.

## Deploy

Vercel, source-only. See `vercel.json` (rewrites `/` and `/(.*)` to
`/api/index`, 30s maxDuration). Live at
https://cmc-agent-tools.vercel.app — `/health` 200,
`/api/quote?symbol=BTC` without payment → 402 with `PAYMENT-REQUIRED`.

Known platform quirk (2026-11-30): `GET /` on the deployment returns 500
`FUNCTION_INVOCATION_FAILED`, while `/health`, `/api/quote` and
`/api/index` all work. The same failure exists on the sibling
arc-x402-api deployment (same Vercel shape, plain JS), and local
probes show the Express app handles every URL shape without throwing —
the crash is in Vercel's root-path invocation, not the app. Four
deployment variants were tried (two rewrite shapes, `/(.+)` +
static `index.html`, single rewrite); the failure is identical in all
of them, so it is reported here rather than worked around with a hack.
`/health` and `/api/quote` are the verified routes.

## License

MIT
