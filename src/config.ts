import { z } from "zod";
import { StrKey } from "@stellar/stellar-sdk";
import { isValidStellarAddress } from "./utils/stellar.js";

// ---------------------------------------------------------------------------
// Centralized numeric environment-variable parsing (#624)
// ---------------------------------------------------------------------------
// Bare `parseInt(process.env.<NAME> || "default", 10)` silently turns typos such as
// RATE_LIMIT_MAX=100r (or an empty-but-set value) into NaN or a truncated
// number. NodeCache({ stdTTL: NaN }) and setTimeout(fn, NaN) then misbehave
// in hard-to-diagnose ways (a NaN poll interval hot-loops against the RPC).
//
// Every numeric setting lives here behind live getters, so tests can override
// values via process.env without re-importing modules. Invalid values throw
// with the variable named; validateConfigAtStartup() touches every setting so
// a bad value fails fast at boot instead of at first use.
//
// Note (#1049): express-rate-limit's `windowMs` is read once at limiter
// construction, so a changed RATE_LIMIT_WINDOW_MS is only picked up after
// calling rebuildLimiters() (exported from src/middleware/rateLimiter.ts).
// The rate-limit max values are read lazily per request and need no rebuild.

const intSchema = z.coerce.number().int();

export function readIntEnv(name: string, fallback: number, min = 0, max = Infinity): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const normalized = raw.trim();
  if (normalized === "") return fallback;
  if (!/^-?\d+$/.test(normalized)) {
    throw new Error(
      `Invalid numeric environment variable ${name}=${JSON.stringify(raw)}: ` +
        `expected an integer (default ${fallback})`,
    );
  }
  const parsed = intSchema.safeParse(normalized);
  const value = parsed.success ? parsed.data : NaN;
  if (!parsed.success || !Number.isFinite(value)) {
    throw new Error(
      `Invalid numeric environment variable ${name}=${JSON.stringify(raw)}: ` +
        `expected an integer (default ${fallback})`,
    );
  }
  if (value < min) {
    throw new Error(
      `Invalid numeric environment variable ${name}=${JSON.stringify(raw)}: ` +
        `must be >= ${min} (default ${fallback})`,
    );
  }
  if (value > max) {
    throw new Error(
      `Invalid numeric environment variable ${name}=${JSON.stringify(raw)}: ` +
        `must be <= ${max} (default ${fallback})`,
    );
  }
  return value;
}

/** First set (non-empty) variable wins; validation errors name that variable. */
function readFirstIntEnv(names: string[], fallback: number, min = 0, max = Infinity): number {
  for (const name of names) {
    const raw = process.env[name];
    if (raw !== undefined && raw.trim() !== "") return readIntEnv(name, fallback, min, max);
  }
  return fallback;
}

const IS_TEST_ENV = process.env.NODE_ENV === "test";

function testAwareFallback(testValue: number, prodValue: number): number {
  return IS_TEST_ENV ? testValue : prodValue;
}

const BYTE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4,
  pb: 1024 ** 5,
};

/**
 * Parse a body-size string such as "64kb" or "1mb" (1024-based, a bare number
 * is bytes), the same format express.json() accepts. Returns null when the
 * value is not a valid size.
 */
function parseByteSize(raw: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb|pb)?$/i.exec(raw.trim());
  if (!match) return null;
  const unit = (match[2] ?? "b").toLowerCase();
  const value = Math.floor(parseFloat(match[1]) * BYTE_UNITS[unit]);
  return Number.isFinite(value) ? value : null;
}

export const config = {
  get contractId(): string {
    const value = (process.env.CONTRACT_ID || "").trim();
    if (value !== "" && !StrKey.isValidContract(value)) {
      throw new Error(`Invalid environment variable CONTRACT_ID: not a valid Stellar contract ID`);
    }
    return value;
  },

  /**
   * `FACTORY_CONTRACT_ID`: the escrow factory contract, used to choose
   * between the factory's and an escrow's token/whitelist methods (#1131).
   * Unset is a valid, common configuration (no factory deployed yet); a
   * typo'd value is not, since it silently misclassifies the real factory.
   */
  get factoryContractId(): string | undefined {
    const value = (process.env.FACTORY_CONTRACT_ID || "").trim();
    if (value === "") return undefined;
    if (!StrKey.isValidContract(value)) {
      throw new Error(`Invalid environment variable FACTORY_CONTRACT_ID: not a valid Stellar contract ID`);
    }
    return value;
  },

  // HTTP server port (#1065)
  get port(): number {
    return readIntEnv("PORT", 3001, 1, 65535);
  },

  get jsonBodyLimit(): string {
    const raw = (process.env.JSON_BODY_LIMIT || "64kb").trim() || "64kb";
    const parsed = parseByteSize(raw);
    if (parsed === null || parsed <= 0) {
      throw new Error(
        `Invalid environment variable JSON_BODY_LIMIT=${JSON.stringify(raw)}: ` +
          `expected a positive byte size (e.g. "64kb", "1mb")`,
      );
    }
    const allowLarge =
      (process.env.JSON_BODY_LIMIT_ALLOW_LARGE || "").trim().toLowerCase() ===
      "true";
    const maxBytes = 1024 * 1024;
    if (!allowLarge && parsed > maxBytes) {
      throw new Error(
        `Invalid environment variable JSON_BODY_LIMIT=${JSON.stringify(raw)}: ` +
          `must be <= 1mb unless JSON_BODY_LIMIT_ALLOW_LARGE=true`,
      );
    }
    return raw;
  },

  // RPC / Stellar
  // The only reads of SOROBAN_RPC_URL and SOROBAN_NETWORK_PASSPHRASE (#1076):
  // the startup network check and every transaction builder share these values.
  get sorobanRpcUrl(): string {
    return process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
  },
  get networkPassphrase(): string {
    return (
      process.env.SOROBAN_NETWORK_PASSPHRASE ||
      "Test SDF Network ; September 2015"
    );
  },
  get rpcTimeoutMs(): number {
    return readIntEnv("RPC_TIMEOUT_MS", 10000, 1);
  },
  /** Source account for read-only simulations; all-zero account when unset (#1080). */
  get simulationSource(): string {
    const raw = (process.env.SIMULATION_SOURCE || "").trim();
    if (raw === "") {
      return "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    }
    if (!isValidStellarAddress(raw)) {
      throw new Error(
        `Invalid environment variable SIMULATION_SOURCE=${JSON.stringify(raw)}: ` +
          `expected a Stellar account address (G...)`,
      );
    }
    return raw;
  },

  // Token metadata cache TTLs in seconds (#1077)
  get tokenMetadataCacheTtlS(): number {
    return readIntEnv("TOKEN_METADATA_CACHE_TTL_SECONDS", 86400, 60);
  },
  get tokenMetadataFailureTtlS(): number {
    return readIntEnv("TOKEN_METADATA_FAILURE_TTL_SECONDS", 60, 1);
  },

  // Route cache TTLs (seconds)
  get whitelistCacheTtlS(): number {
    return readIntEnv("WHITELIST_CACHE_TTL_S", 60);
  },
  get claimAutoReleaseCacheTtlS(): number {
    return readIntEnv("CLAIM_AUTO_RELEASE_CACHE_TTL_S", 60);
  },
  get submitCacheTtlS(): number {
    return readIntEnv("SUBMIT_CACHE_TTL_S", 30);
  },
  get buildTxCacheTtlS(): number {
    return readIntEnv("BUILD_TX_CACHE_TTL_S", 30);
  },
  get timeRemainingCacheTtlS(): number {
    return readIntEnv("TIME_REMAINING_CACHE_TTL_S", 15);
  },
  get partialReleaseCacheTtlS(): number {
    return readIntEnv("PARTIAL_RELEASE_CACHE_TTL_S", 30);
  },
  get feePreviewCacheTtlS(): number {
    return readIntEnv("FEE_PREVIEW_CACHE_TTL_S", 30);
  },
  get jobStateCacheTtlS(): number {
    return readIntEnv("JOB_STATE_CACHE_TTL_S", 5, 0);
  },

  // Unsigned XDR validity window handed to the frontend (#677, #1094).
  // Previously parsed in routes/jobs/caches.ts with a silent clamp, so a
  // typo was quietly reinterpreted instead of failing startup. The bounds
  // are the same 120–300 s window the clamp used to enforce, now explicit.
  get unsignedTxTimeoutS(): number {
    const value = readIntEnv("UNSIGNED_TX_TIMEOUT_S", 180, 120);
    if (value > 300) {
      throw new Error(
        `Invalid numeric environment variable UNSIGNED_TX_TIMEOUT_S=${JSON.stringify(process.env.UNSIGNED_TX_TIMEOUT_S)}: ` +
          `must be <= 300 (default 180)`,
      );
    }
    return value;
  },

  /**
   * A cached unsigned XDR is only served while at least this many seconds of
   * its time bound remain; otherwise a fresh one is built (#677). Must stay
   * strictly below `unsignedTxTimeoutS` (checked in validateRelationships).
   */
  get unsignedTxMinRemainingS(): number {
    return readIntEnv("UNSIGNED_TX_MIN_REMAINING_S", 20, 0);
  },

  // Rate limiting
  get rateLimitWindowMs(): number {
    return readIntEnv("RATE_LIMIT_WINDOW_MS", 60000, 1);
  },
  get rateLimitMax(): number {
    return readIntEnv("RATE_LIMIT_MAX", 100);
  },
  get rateLimitMaxStrict(): number {
    return readIntEnv("RATE_LIMIT_MAX_STRICT", 10);
  },
  get byWalletRateLimitMax(): number {
    return readIntEnv("BY_WALLET_RATE_LIMIT_MAX", 30, 1);
  },
  get webhookRateLimitMax(): number {
    return readIntEnv("WEBHOOK_RATE_LIMIT_MAX", 30, 1);
  },

  // Indexer RPC retry/backoff
  get indexerRpcMaxRetries(): number {
    return readIntEnv("INDEXER_RPC_MAX_RETRIES", 5);
  },
  get indexerRpcInitialBackoffMs(): number {
    return readIntEnv(
      "INDEXER_RPC_INITIAL_BACKOFF_MS",
      testAwareFallback(1, 1000),
      1,
    );
  },
  get indexerRpcBackoffMultiplier(): number {
    return readIntEnv("INDEXER_RPC_BACKOFF_MULTIPLIER", 2, 1);
  },
  get indexerRpcMaxBackoffMs(): number {
    return readIntEnv(
      "INDEXER_RPC_MAX_BACKOFF_MS",
      testAwareFallback(5, 30000),
      1,
    );
  },

  // Indexer runner failure/stall tracking
  get indexerRunnerFailureThreshold(): number {
    return readFirstIntEnv(
      ["INDEXER_RUNNER_FAILURE_THRESHOLD", "POLLER_FAILURE_THRESHOLD"],
      3,
      1,
    );
  },
  get indexerRunnerStallThresholdMs(): number {
    return readFirstIntEnv(
      ["INDEXER_RUNNER_STALL_THRESHOLD_MS", "POLLER_STALL_THRESHOLD_MS"],
      120000,
      1,
    );
  },

  // Poll loop intervals
  get pollIntervalMs(): number {
    return readIntEnv("POLL_INTERVAL_MS", 15000, 1);
  },
  get pollIntervalMaxMs(): number {
    return readIntEnv("POLL_INTERVAL_MAX_MS", 120000, 1);
  },
  get pollDiagnosticLogMinIntervalMs(): number {
    return readIntEnv("POLL_DIAGNOSTIC_LOG_MIN_INTERVAL_MS", 60000, 1);
  },
  get maxLedgersPerImport(): number {
    return readIntEnv("MAX_LEDGERS_PER_IMPORT", 10000, 1);
  },
  get reconciliationRetentionDays(): number {
    return readIntEnv("RECONCILIATION_RETENTION_DAYS", 14, 1);
  },

  // Readiness probe (#622)
  get readyMaxPollAgeMs(): number {
    return readIntEnv(
      "READY_MAX_POLL_AGE_MS",
      readIntEnv("POLL_INTERVAL_MAX_MS", 120000, 1) * 3,
      1,
    );
  },
  // #893: ~10 min of Stellar ledgers (5 s each).
  get readyMaxLedgerLag(): number {
    return readIntEnv("READY_MAX_LEDGER_LAG", 120, 0);
  },

  // Webhook delivery bookkeeping retention (#940)
  get webhookDeliveryRetentionDays(): number {
    return readIntEnv("WEBHOOK_DELIVERY_RETENTION_DAYS", 7, 1);
  },

  // Graceful shutdown (#623)
  get shutdownTimeoutMs(): number {
    return readIntEnv("SHUTDOWN_TIMEOUT_MS", 10000, 1);
  },

  // Scheduled reconciliation (#714, #926)
  get reconcileIntervalMs(): number {
    return readIntEnv("RECONCILE_INTERVAL_MS", 3600000, 1);
  },

  // Legacy API sunset (#929)
  get legacyApiSunset(): string | undefined {
    const raw = process.env.LEGACY_API_SUNSET;
    if (raw === undefined || raw.trim() === "") return undefined;
    const date = new Date(raw.trim());
    if (Number.isNaN(date.getTime())) {
      throw new Error(
        `Invalid date environment variable LEGACY_API_SUNSET=${JSON.stringify(raw)}: expected an ISO date string`,
      );
    }
    return date.toUTCString();
  },

  // Webhook delivery (#859). Previously read at module load with bare
  // parseInt in src/indexer/webhook-delivery.ts, so a typo'd value silently
  // fell back to the default (for the two bounds) or became NaN (for the
  // three retry/dead-letter settings), permanently disabling retries and
  // dead-lettering instead of failing startup.
  get webhookTimeoutMs(): number {
    return readIntEnv("WEBHOOK_TIMEOUT_MS", 5000, 1);
  },
  get webhookDisableAfter(): number {
    return readIntEnv("WEBHOOK_DISABLE_AFTER", 50, 1);
  },
  get webhookDeliveryPageSize(): number {
    return readIntEnv("WEBHOOK_DELIVERY_PAGE_SIZE", 500, 1);
  },
  get webhookRetryBaseDelayMs(): number {
    return readIntEnv("WEBHOOK_RETRY_BASE_DELAY_MS", 60000, 1);
  },
  get webhookRetryMaxAgeDays(): number {
    return readIntEnv("WEBHOOK_RETRY_MAX_AGE_DAYS", 7, 1);
  },
  get webhookMaxDeliveryAttempts(): number {
    return readIntEnv("WEBHOOK_MAX_DELIVERY_ATTEMPTS", 25, 1);
  },
  // A leaked or misused admin key can register unbounded subscriptions on
  // one hot contract; every indexed event then fans out to all of them
  // (#1137). Subscribing already needs the admin key, so this is not an
  // anonymous-attacker limit, just a bound on the blast radius of a leaked one.
  get webhookMaxSubscriptionsPerContract(): number {
    return readIntEnv("WEBHOOK_MAX_SUBSCRIPTIONS_PER_CONTRACT", 20, 1);
  },
  get webhookMaxUrlLength(): number {
    return readIntEnv("WEBHOOK_MAX_URL_LENGTH", 2048, 1);
  },

  // Operator alerting (#1042). Empty URL disables alerting entirely.
  get opsAlertWebhookUrl(): string {
    return (process.env.OPS_ALERT_WEBHOOK_URL || "").trim();
  },
  get opsAlertMinIntervalS(): number {
    return readIntEnv("OPS_ALERT_MIN_INTERVAL_S", 900, 0);
  },

  // Upper bound on every in-memory NodeCache (#1043). Without `maxKeys`
  // node-cache grows without limit; a burst of attacker-controlled cache keys
  // (build-tx, fee-preview, wallet lookups) can OOM the 512 MB container.
  // Sized to normal working sets; overflow is treated as a cache miss.
  get cacheMaxKeys(): number {
    return readIntEnv("CACHE_MAX_KEYS", 5000, 1);
  },

  // Per-contract email notifications (#1044). An unset/empty SMTP_URL disables
  // the feature entirely: the endpoints reply 503 and no delivery is attempted.
  get smtpUrl(): string {
    return (process.env.SMTP_URL || "").trim();
  },
  get emailFrom(): string {
    return (process.env.EMAIL_FROM || "no-reply@milesto.local").trim();
  },
  /**
   * Absolute base URL used to build one-click confirmation / unsubscribe links.
   * Must be reachable by the recipient (i.e. the public frontend origin).
   */
  get emailPublicBaseUrl(): string {
    return (process.env.EMAIL_PUBLIC_BASE_URL || "http://localhost:3000")
      .trim()
      .replace(/\/+$/, "");
  },
  get emailRateLimitWindowMs(): number {
    return readIntEnv("EMAIL_RATE_LIMIT_WINDOW_MS", 3600000, 1);
  },
  /** Max subscribe requests per source IP per window. */
  get emailRateLimitMaxPerIp(): number {
    return readIntEnv("EMAIL_RATE_LIMIT_MAX_PER_IP", 5, 1);
  },
  /** Max subscribe requests per recipient address per window. */
  get emailRateLimitMaxPerEmail(): number {
    return readIntEnv("EMAIL_RATE_LIMIT_MAX_PER_EMAIL", 3, 1);
  },
  /** Max active/pending subscriptions a single email address may hold. */
  get emailMaxSubscriptionsPerEmail(): number {
    return readIntEnv("EMAIL_MAX_SUBSCRIPTIONS_PER_EMAIL", 20, 1);
  },
  /** Bound on the in-memory email delivery queue; overflow is dropped, logged. */
  get emailDeliveryQueueMax(): number {
    return readIntEnv("EMAIL_DELIVERY_QUEUE_MAX", 1000, 1);
  },

  // ---------------------------------------------------------------------------
  // Inclusion fee settings (#1119)
  // ---------------------------------------------------------------------------
  // Previously read ad-hoc inside fee-helper.ts with a permissive
  // readPositiveIntEnv that silently fell back on any non-plain-digits value
  // (e.g. "feeStats" with wrong case, "1e3", "100 "). Now validated at startup
  // through config.ts so a misconfigured strategy or an impossible
  // MAX < fixed-fee is caught immediately.

  /**
   * `INCLUSION_FEE_STRATEGY`: "fixed" (default) or "feeStats".
   * Any other value fails startup naming the variable.
   */
  get inclusionFeeStrategy(): "fixed" | "feeStats" {
    const raw = (process.env.INCLUSION_FEE_STRATEGY || "fixed").trim();
    if (raw !== "fixed" && raw !== "feeStats") {
      throw new Error(
        `Invalid environment variable INCLUSION_FEE_STRATEGY=${JSON.stringify(raw)}: ` +
          `expected "fixed" or "feeStats"`,
      );
    }
    return raw;
  },

  /**
   * `INCLUSION_FEE_STROOPS`: the fixed inclusion fee in stroops.
   * Must be a positive integer. Defaults to the SDK's BASE_FEE (100 stroops).
   */
  get inclusionFeeStroops(): number {
    return readIntEnv("INCLUSION_FEE_STROOPS", 100, 1);
  },

  /**
   * `MAX_INCLUSION_FEE_STROOPS`: upper bound applied to fee-stats-derived fees.
   * Must be >= INCLUSION_FEE_STROOPS; enforced in validateRelationships().
   */
  get maxInclusionFeeStroops(): number {
    return readIntEnv("MAX_INCLUSION_FEE_STROOPS", 100_000, 1);
  },

  /**
   * `INCLUSION_FEE_CACHE_TTL_S`: how long to cache the fee-stats p90 value.
   * Defaults to 15 seconds.
   */
  get feeStatsCacheTtlS(): number {
    return readIntEnv("INCLUSION_FEE_CACHE_TTL_S", 15, 1);
  },
} as const;

/**
 * Per-route rate limiters read `${prefix}_MAX` / `${prefix}_WINDOW_MS` (#873).
 * Each limiter registers its prefix here so validateConfigAtStartup checks it.
 */
const routeRateLimitEnvs = new Map<string, { defaultMax: number; defaultWindowMs: number }>();

export function registerRouteRateLimitEnv(
  prefix: string,
  defaultMax: number,
  defaultWindowMs: number,
): void {
  routeRateLimitEnvs.set(prefix, { defaultMax, defaultWindowMs });
}

/** Throw at startup when any validated env var is invalid, naming the variable. */
export function validateConfigAtStartup(): void {
  // Accessing each property invokes its getter, which throws on invalid input.
  for (const key of Object.keys(config) as Array<keyof typeof config>) {
    void config[key];
  }
  for (const [prefix, { defaultMax, defaultWindowMs }] of routeRateLimitEnvs) {
    readIntEnv(`${prefix}_MAX`, defaultMax, 1);
    readIntEnv(`${prefix}_WINDOW_MS`, defaultWindowMs, 1);
  }
  validateRelationships();
}

/** Throw at startup when related numeric settings violate their ordering. */
function validateRelationships(): void {
  if (config.pollIntervalMs > config.pollIntervalMaxMs) {
    throw new Error(
      `Invalid configuration: POLL_INTERVAL_MS (${config.pollIntervalMs}) ` +
        `must not exceed POLL_INTERVAL_MAX_MS (${config.pollIntervalMaxMs})`,
    );
  }
  if (config.indexerRpcInitialBackoffMs > config.indexerRpcMaxBackoffMs) {
    throw new Error(
      `Invalid configuration: INDEXER_RPC_INITIAL_BACKOFF_MS (${config.indexerRpcInitialBackoffMs}) ` +
        `must not exceed INDEXER_RPC_MAX_BACKOFF_MS (${config.indexerRpcMaxBackoffMs})`,
    );
  }
  if (config.readyMaxPollAgeMs <= config.pollIntervalMs) {
    throw new Error(
      `Invalid configuration: READY_MAX_POLL_AGE_MS (${config.readyMaxPollAgeMs}) ` +
        `must be greater than POLL_INTERVAL_MS (${config.pollIntervalMs})`,
    );
  }
  // #1094: a signing window at or above the transaction's own timeout would
  // make every cached unsigned XDR unservable (or never expiring), so the
  // minimum remaining time has to stay strictly below the timeout.
  if (config.unsignedTxMinRemainingS >= config.unsignedTxTimeoutS) {
    throw new Error(
      `Invalid configuration: UNSIGNED_TX_MIN_REMAINING_S (${config.unsignedTxMinRemainingS}) ` +
        `must be less than UNSIGNED_TX_TIMEOUT_S (${config.unsignedTxTimeoutS})`,
    );
  }

  // #1119: MAX must never be below the fixed fee; otherwise the clamped fee
  // could end up below the "never below the fixed fee" guarantee.
  if (config.maxInclusionFeeStroops < config.inclusionFeeStroops) {
    throw new Error(
      `Invalid configuration: MAX_INCLUSION_FEE_STROOPS (${config.maxInclusionFeeStroops}) ` +
        `must be >= INCLUSION_FEE_STROOPS (${config.inclusionFeeStroops})`,
    );
  }
}
