// CoinMarketCap client — dual transport, one client.
//
// Two surfaces, ONE client: with CMC_API_KEY the client talks to
// https://pro-api.coinmarketcap.com (header X-CMC_PRO_API_KEY); without it,
// the same paths on https://pro-api.coinmarketcap.com/public-api (keyless,
// no header, shared anonymous rate limit).
//
// Endpoint notes (verified live 2026-11-30):
// - /v1 endpoints are DEPRECATED in CMC's current OpenAPI (v3.0.3). Use
//   /v3//v2 where they exist. /v1/cryptocurrency/map and
//   /v1/global-metrics/quotes/latest have no v3 replacement and are used
//   as-is; /v2/cryptocurrency/info 500'd 3x live and is NOT used.
// - /v3/cryptocurrency/quotes/latest returns `data` as an ARRAY and each
//   coin's `quote` as a LIST — parse quote[0], never key by symbol.
// - The dedicated /v1/cryptocurrency/trending/gainers-losers is NOT keyless
//   and NOT on the free Basic key (Startup+ only) — top_gainers_losers
//   uses sorted /v3/cryptocurrency/listings/latest instead, with a
//   market-cap floor so results are not microcap noise.
// - Keyless rate limit is shared per IP and unpublished; ~12-15 calls in
//   ~2 min trips error 1022, recovering after ~90s idle. Mitigated with
//   an in-memory cache and exponential backoff on 429/1022.

export const KEYED_BASE = "https://pro-api.coinmarketcap.com";
export const KEYLESS_BASE = "https://pro-api.coinmarketcap.com/public-api";

export const CACHE_TTL = {
  quotesMs: 30_000,
  fearGreedMs: 15 * 60_000,
  mapMs: 5 * 60_000,
  listingsMs: 60_000,
  globalMetricsMs: 60_000,
} as const;

/** CMC error payload shape: { status: { error_code, error_message, ... } } */
export class CmcError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  constructor(code: number, message: string, httpStatus = 0) {
    super(message);
    this.name = "CmcError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
  /** 1005 — the endpoint needs a key (not available keyless). */
  get isKeyRequired(): boolean {
    return this.code === 1005;
  }
  /** 1006 — the caller's plan does not cover this endpoint. */
  get isPlanNotAuthorized(): boolean {
    return this.code === 1006;
  }
  /** 1022 — the shared anonymous limit was hit; wait and retry. */
  get isAnonymousLimit(): boolean {
    return this.code === 1022;
  }
}

export interface Quote {
  id: number;
  name: string;
  symbol: string;
  slug: string;
  cmc_rank: number | null;
  price: number;
  volume_24h: number | null;
  volume_change_24h: number | null;
  percent_change_1h: number | null;
  percent_change_24h: number | null;
  percent_change_7d: number | null;
  percent_change_30d: number | null;
  percent_change_60d: number | null;
  percent_change_90d: number | null;
  market_cap: number | null;
  fully_diluted_market_cap: number | null;
  market_cap_dominance: number | null;
  last_updated: string | null;
}

export interface FearGreed {
  value: number;
  value_classification: string;
  last_updated: string | null;
}

export interface TokenMatch {
  id: number;
  name: string;
  symbol: string;
  slug: string;
  rank: number | null;
  is_active: boolean;
  first_historical_data: string | null;
  last_historical_data: string | null;
}

export interface MarketOverview {
  total_market_cap: number | null;
  total_volume_24h: number | null;
  altcoin_market_cap: number | null;
  altcoin_volume_24h: number | null;
  defi_volume_24h: number | null;
  defi_market_cap: number | null;
  stablecoin_volume_24h: number | null;
  stablecoin_market_cap: number | null;
  derivatives_volume_24h: number | null;
  last_updated: string | null;
}

export interface CmcClientOptions {
  apiKey?: string;
  /** Injectable fetch for tests. Defaults to global fetch. */
  fetchFn?: typeof fetch;
  /** Injectable sleep for tests (defaults to real setTimeout). */
  sleepFn?: (ms: number) => Promise<void>;
  /** Max retries on 429 / error 1022. Default 3. */
  maxRetries?: number;
}

interface CacheEntry {
  at: number;
  ttlMs: number;
  data: unknown;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export class CmcClient {
  readonly apiKey: string | undefined;
  readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(opts: CmcClientOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.CMC_API_KEY ?? undefined;
    this.base = this.apiKey ? KEYED_BASE : KEYLESS_BASE;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.sleepFn = opts.sleepFn ?? sleep;
    this.maxRetries = opts.maxRetries ?? 3;
  }

  get keyless(): boolean {
    return !this.apiKey;
  }

  /** Cache size (tests / diagnostics). */
  cacheSize(): number {
    return this.cache.size;
  }

  clearCache(): void {
    this.cache.clear();
  }

  private cacheGet<T>(key: string): T | undefined {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at > hit.ttlMs) {
      this.cache.delete(key);
      return undefined;
    }
    return hit.data as T;
  }

  private cacheSet(key: string, ttlMs: number, data: unknown): void {
    this.cache.set(key, { at: Date.now(), ttlMs, data });
  }

  /**
   * One CMC call with cache + retry. `cacheTtlMs: 0` disables caching.
   * Retries 429 and error 1022 (anonymous limit) with exponential backoff
   * (1s, 2s, 4s); all other CMC errors throw immediately with a clear
   * message naming the code.
   */
  private async request<T>(
    path: string,
    cacheKey: string,
    cacheTtlMs: number,
  ): Promise<T> {
    if (cacheTtlMs > 0) {
      const hit = this.cacheGet<T>(cacheKey);
      if (hit !== undefined) return hit;
    }
    let lastErr: CmcError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) {
        await this.sleepFn(1000 * 2 ** (attempt - 1));
      }
      let res: Response;
      try {
        res = await this.fetchFn(`${this.base}${path}`, {
          headers: this.apiKey
            ? {
                "X-CMC_PRO_API_KEY": this.apiKey,
                accept: "application/json",
              }
            : { accept: "application/json" },
        });
      } catch (err) {
        throw new CmcError(0, `CMC request failed: ${String(err)}`, 0);
      }
      const body = (await res.json().catch(() => ({}))) as {
        status?: {
          error_code?: number;
          error_message?: string;
        };
        data?: unknown;
      };
      // NOTE: the keyless public API returns error_code as a STRING
      // ("0" on success, "500" on an internal error) with HTTP 200, so
      // coerce to a number before comparing.
      const errCode = Number(body?.status?.error_code ?? 0) || 0;
      const errMsg = body?.status?.error_message ?? "";
      if (res.ok && errCode === 0) {
        const data = body.data as T;
        if (cacheTtlMs > 0) this.cacheSet(cacheKey, cacheTtlMs, data);
        return data;
      }
      const code = errCode || res.status;
      const message = humanizeCmcError(code, errMsg, res.status, path);
      const err = new CmcError(code, message, res.status);
      const retryable =
        res.status === 429 ||
        err.isAnonymousLimit ||
        res.status >= 500 ||
        errCode === 500; // CMC "500" INTERNAL_SERVER_ERROR (HTTP 200 body)
      if (!retryable || attempt === this.maxRetries) throw err;
      lastErr = err;
    }
    // Unreachable: the loop either returns or throws.
    throw lastErr ?? new CmcError(0, "CMC request failed", 0);
  }

  /** GET /v3/cryptocurrency/quotes/latest — `data` is an ARRAY, `quote` a LIST. */
  async getPrice(symbol: string, convert = "USD"): Promise<Quote> {
    const sym = symbol.trim().toUpperCase();
    if (!sym) throw new CmcError(400, "get_price: symbol is required", 400);
    const path =
      `/v3/cryptocurrency/quotes/latest?symbol=${encodeURIComponent(sym)}` +
      `&convert=${encodeURIComponent(convert.toUpperCase())}`;
    const data = await this.request<unknown[]>(
      path,
      `quotes:${sym}:${convert.toUpperCase()}`,
      CACHE_TTL.quotesMs,
    );
    if (!Array.isArray(data) || data.length === 0) {
      throw new CmcError(
        404,
        `get_price: no quote found for symbol ${sym}`,
        404,
      );
    }
    return parseQuote(data[0]);
  }

  /** GET /v3/fear-and-greed/latest — 1 credit, cache 15 min. */
  async getFearGreed(): Promise<FearGreed> {
    const data = await this.request<Record<string, unknown>>(
      "/v3/fear-and-greed/latest",
      "fear-greed",
      CACHE_TTL.fearGreedMs,
    );
    const value = data?.value;
    const classification = data?.value_classification;
    if (typeof value !== "number" || typeof classification !== "string") {
      throw new CmcError(
        0,
        "fear_greed: unexpected response shape from CMC",
        0,
      );
    }
    return {
      value,
      value_classification: classification,
      last_updated:
        typeof data.last_updated === "string" ? data.last_updated : null,
    };
  }

  /**
   * GET /v1/cryptocurrency/map — 0 credits. `symbol=BTC` returns MULTIPLE
   * matches (e.g. id 38552 "Bitcoin Base"), so callers get the ranked list
   * and disambiguate by id; this method never silently picks one.
   */
  async tokenSearch(query: string, limit = 10): Promise<TokenMatch[]> {
    const q = query.trim().toUpperCase();
    if (!q) throw new CmcError(400, "token_search: query is required", 400);
    const data = await this.request<unknown[]>(
      `/v1/cryptocurrency/map?symbol=${encodeURIComponent(q)}` +
        `&limit=${Math.max(1, Math.min(100, limit))}`,
      `map:${q}:${limit}`,
      CACHE_TTL.mapMs,
    );
    if (!Array.isArray(data)) {
      throw new CmcError(
        0,
        "token_search: unexpected response shape from CMC",
        0,
      );
    }
    return data.map((m) => {
      const r = m as Record<string, unknown>;
      return {
        id: num(r.id),
        name: str(r.name),
        symbol: str(r.symbol),
        slug: str(r.slug),
        rank: r.rank == null ? null : num(r.rank),
        is_active: r.is_active === 1 || r.is_active === true,
        first_historical_data: strOrNull(r.first_historical_data),
        last_historical_data: strOrNull(r.last_historical_data),
      };
    });
  }

  /**
   * GET /v1/global-metrics/quotes/latest — returns ONLY data.quote.USD
   * fields. Top-level dominance fields were not verified on the official
   * endpoint and are deliberately NOT reported.
   */
  async marketOverview(convert = "USD"): Promise<MarketOverview> {
    const conv = convert.trim().toUpperCase();
    const data = await this.request<Record<string, unknown>>(
      `/v1/global-metrics/quotes/latest?convert=${encodeURIComponent(conv)}`,
      `global:${conv}`,
      CACHE_TTL.globalMetricsMs,
    );
    const quote = (data?.quote ?? {}) as Record<string, unknown>;
    const usd = (quote[conv] ?? {}) as Record<string, unknown>;
    if (typeof usd !== "object" || usd === null || !("total_market_cap" in usd)) {
      throw new CmcError(
        0,
        "market_overview: unexpected response shape from CMC",
        0,
      );
    }
    return {
      total_market_cap: numOrNull(usd.total_market_cap),
      total_volume_24h: numOrNull(usd.total_volume_24h),
      altcoin_market_cap: numOrNull(usd.altcoin_market_cap),
      altcoin_volume_24h: numOrNull(usd.altcoin_volume_24h),
      defi_volume_24h: numOrNull(usd.defi_volume_24h),
      defi_market_cap: numOrNull(usd.defi_market_cap),
      stablecoin_volume_24h: numOrNull(usd.stablecoin_volume_24h),
      stablecoin_market_cap: numOrNull(usd.stablecoin_market_cap),
      derivatives_volume_24h: numOrNull(usd.derivatives_volume_24h),
      last_updated: strOrNull(usd.last_updated),
    };
  }

  /**
   * Top gainers + losers over 24h, large-cap only.
   * Uses sorted /v3/cryptocurrency/listings/latest (the dedicated
   * /v1/cryptocurrency/trending/gainers-losers needs a paid Startup+ plan
   * and is not keyless). If the sorted call fails for a non-rate-limit
   * reason (e.g. the sort params are rejected), falls back to deriving
   * gainers/losers from one unsorted listings call in code — never faked.
   * If a sorted call succeeds but returns a SHORT list (live quirk: the
   * asc call returned 1 item for limit=100), the short side is topped up
   * from one unsorted call.
   */
  async topGainersLosers(
    limit = 10,
    convert = "USD",
    minMarketCap = 100_000_000,
  ): Promise<{ gainers: Quote[]; losers: Quote[]; source: string }> {
    const conv = convert.trim().toUpperCase();
    const n = Math.max(1, Math.min(20, limit));
    const base =
      `/v3/cryptocurrency/listings/latest?convert=${encodeURIComponent(conv)}` +
      `&limit=100&market_cap_min=${minMarketCap}`;
    try {
      const [desc, asc] = await Promise.all([
        this.request<unknown[]>(
          `${base}&sort=percent_change_24h&sort_dir=desc`,
          `listings:desc:${conv}:${minMarketCap}`,
          CACHE_TTL.listingsMs,
        ),
        this.request<unknown[]>(
          `${base}&sort=percent_change_24h&sort_dir=asc`,
          `listings:asc:${conv}:${minMarketCap}`,
          CACHE_TTL.listingsMs,
        ),
      ]);
      let gainers = parseQuoteList(desc).slice(0, n);
      let losers = parseQuoteList(asc).slice(0, n);
      let source = "sorted-listings";
      // Live quirk (seen 2026-11-30, twice): the asc-sorted call succeeds
      // but returns a SHORT list (1 item for limit=100) while desc returns
      // a full page. Top up the short side from one unsorted call, sorted
      // in code — never faked, never duplicated by id.
      if (gainers.length < n || losers.length < n) {
        try {
          const all = await this.request<unknown[]>(
            base,
            `listings:unsorted:${conv}:${minMarketCap}`,
            CACHE_TTL.listingsMs,
          );
          const parsed = parseQuoteList(all).filter(
            (q) => q.percent_change_24h != null,
          );
          const sorted = [...parsed].sort(
            (a, b) => (b.percent_change_24h ?? 0) - (a.percent_change_24h ?? 0),
          );
          if (gainers.length < n) {
            const seen = new Set(gainers.map((g) => g.id));
            gainers = [
              ...gainers,
              ...sorted.filter((q) => !seen.has(q.id)),
            ].slice(0, n);
          }
          if (losers.length < n) {
            const seen = new Set(losers.map((g) => g.id));
            losers = [
              ...losers,
              ...[...sorted].reverse().filter((q) => !seen.has(q.id)),
            ].slice(0, n);
          }
          source = "sorted-listings+derived-topup";
        } catch {
          // Top-up failed (e.g. listings 500s) — return the short but
          // real sorted lists and say so.
          source = "sorted-listings-partial";
        }
      }
      return { gainers, losers, source };
    } catch (err) {
      if (err instanceof CmcError && (err.isAnonymousLimit || err.httpStatus === 429)) {
        throw err; // rate limit: do NOT spend more calls on a fallback
      }
      // Sorted variant rejected (or another non-rate-limit failure):
      // derive from one unsorted listings call, sorted in code.
      const all = await this.request<unknown[]>(
        base,
        `listings:unsorted:${conv}:${minMarketCap}`,
        CACHE_TTL.listingsMs,
      );
      const parsed = parseQuoteList(all).filter(
        (q) => q.percent_change_24h != null,
      );
      const sorted = [...parsed].sort(
        (a, b) => (b.percent_change_24h ?? 0) - (a.percent_change_24h ?? 0),
      );
      return {
        gainers: sorted.slice(0, n),
        losers: sorted.slice(-n).reverse(),
        source: "unsorted-listings-derived",
      };
    }
  }
}

function humanizeCmcError(
  code: number,
  raw: string,
  httpStatus: number,
  path: string,
): string {
  switch (code) {
    case 1005:
      return (
        `CMC error 1005 (key required): ${path} is not available on the ` +
        `keyless public API — set CMC_API_KEY to use it. ${raw}`
      );
    case 1006:
      return (
        `CMC error 1006 (plan not authorized): ${path} is not covered by ` +
        `the current API plan (e.g. the gainers-losers endpoint needs ` +
        `Startup+). ${raw}`
      );
    case 1022:
      return (
        `CMC error 1022 (anonymous limit): the shared keyless rate limit ` +
        `was reached — wait ~90s and retry. ${raw}`
      );
    case 400:
      return `CMC error 400 (bad request) on ${path}: ${raw}`;
    case 401:
      return `CMC error 401 (unauthorized) on ${path}: ${raw}`;
    case 429:
      return `CMC HTTP 429 (rate limited) on ${path}: ${raw}`;
    default:
      return `CMC error ${code} (HTTP ${httpStatus}) on ${path}: ${raw}`;
  }
}

/** Parse one coin from a /v3 quotes/listings entry: quote is a LIST. */
export function parseQuote(raw: unknown): Quote {
  const r = raw as Record<string, unknown>;
  const quoteList = r.quote as unknown[];
  const q = (
    Array.isArray(quoteList) && quoteList.length > 0
      ? (quoteList[0] as Record<string, unknown>)
      : {}
  ) as Record<string, unknown>;
  return {
    id: num(r.id),
    name: str(r.name),
    symbol: str(r.symbol),
    slug: str(r.slug),
    cmc_rank: r.cmc_rank == null ? null : num(r.cmc_rank),
    price: num(q.price),
    volume_24h: numOrNull(q.volume_24h),
    volume_change_24h: numOrNull(q.volume_change_24h),
    percent_change_1h: numOrNull(q.percent_change_1h),
    percent_change_24h: numOrNull(q.percent_change_24h),
    percent_change_7d: numOrNull(q.percent_change_7d),
    percent_change_30d: numOrNull(q.percent_change_30d),
    percent_change_60d: numOrNull(q.percent_change_60d),
    percent_change_90d: numOrNull(q.percent_change_90d),
    market_cap: numOrNull(q.market_cap),
    fully_diluted_market_cap: numOrNull(q.fully_diluted_market_cap),
    market_cap_dominance: numOrNull(q.market_cap_dominance),
    last_updated: strOrNull(q.last_updated),
  };
}

export function parseQuoteList(data: unknown): Quote[] {
  if (!Array.isArray(data)) return [];
  return data.map(parseQuote);
}

function num(v: unknown): number {
  return typeof v === "number" ? v : Number(v ?? 0);
}

function numOrNull(v: unknown): number | null {
  return v == null ? null : Number(v);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : String(v ?? "");
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}
