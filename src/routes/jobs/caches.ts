import { createHash } from "node:crypto";
import NodeCache from "node-cache";
import { config } from "../../config.js";
import { safeCacheSet } from "../../utils/cache.js";

export const WHITELIST_TTL = config.whitelistCacheTtlS;
export const whitelistCache = new NodeCache({
  stdTTL: WHITELIST_TTL,
  useClones: false,
  maxKeys: config.cacheMaxKeys,
});
export const inFlightWhitelistRequests = new Map<string, Promise<string[]>>();
export function resetWhitelistCache(): void {
  whitelistCache.flushAll();
  inFlightWhitelistRequests.clear();
}

export interface BuildTxFee {
  total: string;
  inclusion: string;
  resource: string;
}

export interface BuildTxPayload {
  xdr: string;
  hash: string;
  validUntil: number;
  fee: BuildTxFee;
}

export const CLAIM_AUTO_RELEASE_TTL = config.claimAutoReleaseCacheTtlS;
export const claimAutoReleaseCache = new NodeCache({
  stdTTL: CLAIM_AUTO_RELEASE_TTL,
  useClones: false,
  maxKeys: config.cacheMaxKeys,
});
export const inFlightClaimAutoReleaseRequests = new Map<string, Promise<BuildTxPayload>>();
export function resetClaimAutoReleaseCache(): void {
  claimAutoReleaseCache.flushAll();
  inFlightClaimAutoReleaseRequests.clear();
}

export const SUBMIT_CACHE_TTL = config.submitCacheTtlS;
export const submitCache = new NodeCache({
  stdTTL: SUBMIT_CACHE_TTL,
  useClones: false,
  maxKeys: config.cacheMaxKeys,
});
export const inFlightSubmitRequests = new Map<string, Promise<unknown>>();
export function resetSubmitCache(): void {
  submitCache.flushAll();
  inFlightSubmitRequests.clear();
}

/**
 * Cache key for a signed transaction. The signed XDR is 1–2 kB, so keying the
 * cache on it directly wastes memory; the SHA-256 digest is a fixed 64 chars
 * while still collapsing identical submissions to one entry (#1043).
 */
export function submitCacheKey(signedXdr: string): string {
  return createHash("sha256").update(signedXdr).digest("hex");
}

/** Terminal transaction states (SUCCESS / FAILED) never change (#865). */
export const TX_STATUS_CACHE_TTL = 60;
export const txStatusCache = new NodeCache({
  stdTTL: TX_STATUS_CACHE_TTL,
  useClones: false,
  maxKeys: config.cacheMaxKeys,
});
export function resetTxStatusCache(): void {
  txStatusCache.flushAll();
}

export const BUILD_TX_CACHE_TTL = config.buildTxCacheTtlS;
export const buildTxCache = new NodeCache({
  stdTTL: BUILD_TX_CACHE_TTL,
  useClones: false,
  maxKeys: config.cacheMaxKeys,
});
export const inFlightBuildTxRequests = new Map<string, Promise<BuildTxPayload>>();
export function resetBuildTxCache(): void {
  buildTxCache.flushAll();
  inFlightBuildTxRequests.clear();
}

/**
 * Cache key for a build-tx request. `args` may serialise to tens of kilobytes,
 * so only their SHA-256 digest goes into the key (#1092). The `<contractId>:`
 * prefix is what `invalidateContractCaches` matches on. base64url (43 chars)
 * rather than hex keeps the key under 200 chars for every allowed method.
 */
export function buildTxCacheKey(
  contractId: string,
  method: string,
  sourceAddress: string,
  args: unknown[],
): string {
  const argsDigest = createHash("sha256").update(JSON.stringify(args)).digest("base64url");
  return `${contractId}:${method}:${sourceAddress}:${argsDigest}`;
}

export const TIME_REMAINING_CACHE_TTL = config.timeRemainingCacheTtlS;
export const timeRemainingCache = new NodeCache({
  stdTTL: TIME_REMAINING_CACHE_TTL,
  useClones: false,
  maxKeys: config.cacheMaxKeys,
});
export const inFlightTimeRemainingRequests = new Map<string, Promise<number>>();
export function resetTimeRemainingCache(): void {
  timeRemainingCache.flushAll();
  inFlightTimeRemainingRequests.clear();
}

export const PARTIAL_RELEASE_CACHE_TTL = config.partialReleaseCacheTtlS;
export const partialReleaseCache = new NodeCache({
  stdTTL: PARTIAL_RELEASE_CACHE_TTL,
  useClones: false,
  maxKeys: config.cacheMaxKeys,
});
export const inFlightPartialReleaseRequests = new Map<string, Promise<BuildTxPayload>>();
export function resetPartialReleaseCache(): void {
  partialReleaseCache.flushAll();
  inFlightPartialReleaseRequests.clear();
}

// ---------------------------------------------------------------------------
// Fee preview cache (#719)
// ---------------------------------------------------------------------------

export const FEE_PREVIEW_CACHE_TTL = config.feePreviewCacheTtlS;
export const feePreviewCache = new NodeCache({
  stdTTL: FEE_PREVIEW_CACHE_TTL,
  useClones: false,
  maxKeys: config.cacheMaxKeys,
});
export const inFlightFeePreviewRequests = new Map<string, Promise<unknown>>();
export function resetFeePreviewCache(): void {
  feePreviewCache.flushAll();
  inFlightFeePreviewRequests.clear();
}

const contractCacheGenerations = new Map<string, number>();

export function getContractCacheGeneration(contractId: string): number {
  return contractCacheGenerations.get(contractId) ?? 0;
}

/**
 * Drop every cached value that an indexed event may have changed for one
 * contract (#934). All per-contract caches use a `<contractId>:` key prefix;
 * the whitelist cache is keyed by the bare contract id and needs its own delete.
 */
export function invalidateContractCaches(contractId: string): void {
  contractCacheGenerations.set(contractId, getContractCacheGeneration(contractId) + 1);
  const prefix = `${contractId}:`;
  const prefixedCaches = [
    claimAutoReleaseCache,
    buildTxCache,
    timeRemainingCache,
    partialReleaseCache,
    feePreviewCache,
  ];
  for (const cache of prefixedCaches) {
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.del(key);
    }
  }
  whitelistCache.del(contractId);
}

/**
 * Cache key for a partial-release build. The amount and source address are
 * part of the key because each combination produces a different unsigned
 * transaction — keying on the contract and milestone alone would serve one
 * caller another caller's XDR. Leading zeros are dropped from the amount: the
 * schema accepts any number of them, which would leave the key unbounded (#1092).
 */
export function partialReleaseCacheKey(
  contractId: string,
  index: string | number,
  amount: unknown,
  sourceAddress: string,
): string {
  const normalizedAmount = String(amount).replace(/^0+(?=\d)/, "");
  return `${contractId}:${index}:${normalizedAmount}:${sourceAddress}`;
}

// ---------------------------------------------------------------------------
// Unsigned XDR validity window + cache freshness (#677)
// ---------------------------------------------------------------------------

/**
 * Time bound (seconds) on unsigned transactions handed to the frontend. The
 * user still has to review and sign in their wallet, so 30s routinely
 * produced txTOO_LATE. Clamped to 120–300s.
 */
export const UNSIGNED_TX_TIMEOUT_S = Math.min(
  300,
  Math.max(120, parseInt(process.env.UNSIGNED_TX_TIMEOUT_S || "180", 10) || 180),
);

/**
 * A cached unsigned XDR is only served while at least this many seconds of
 * its time bound remain; otherwise a fresh one is built.
 */
const parsedMinRemaining = parseInt(process.env.UNSIGNED_TX_MIN_REMAINING_S || "20", 10);
export const UNSIGNED_TX_MIN_REMAINING_S = Number.isNaN(parsedMinRemaining)
  ? 20
  : Math.max(0, parsedMinRemaining);

interface CachedUnsignedXdr extends BuildTxPayload {
  /** Unix seconds: the transaction's timeBounds.maxTime. */
  validUntil: number;
}

/** Reads `maxTime` off a built transaction, falling back to now + timeout. */
export function unsignedTxValidUntil(tx: { timeBounds?: { maxTime: string } }): number {
  const maxTime = Number(tx.timeBounds?.maxTime);
  if (Number.isFinite(maxTime) && maxTime > 0) return maxTime;
  return Math.floor(Date.now() / 1000) + UNSIGNED_TX_TIMEOUT_S;
}

export function isFreshBuildTx(entry: BuildTxPayload): boolean {
  const remaining = entry.validUntil - Date.now() / 1000;
  return remaining >= UNSIGNED_TX_MIN_REMAINING_S;
}

/**
 * Returns the cached build-tx payload only if it still has the minimum signing
 * window left. Stale entries are evicted so the caller rebuilds.
 */
export function getFreshCachedBuildTx(
  cache: NodeCache,
  key: string,
): BuildTxPayload | undefined {
  const entry = cache.get<CachedUnsignedXdr>(key);
  if (entry === undefined) return undefined;
  const remaining = entry.validUntil - Date.now() / 1000;
  if (remaining < UNSIGNED_TX_MIN_REMAINING_S) {
    cache.del(key);
    return undefined;
  }
  return {
    xdr: entry.xdr,
    hash: entry.hash,
    validUntil: entry.validUntil,
    fee: entry.fee,
  };
}

/**
 * Stores a build-tx payload with a TTL that never outlives the point at which
 * it would stop being servable, regardless of the configured cache TTL.
 */
export function setCachedBuildTx(
  cache: NodeCache,
  key: string,
  payload: BuildTxPayload,
  ttlSeconds: number,
): void {
  const servableFor = Math.floor(
    payload.validUntil - Date.now() / 1000 - UNSIGNED_TX_MIN_REMAINING_S,
  );
  const ttl = Math.min(ttlSeconds, servableFor);
  if (ttl <= 0) return;
  safeCacheSet<CachedUnsignedXdr>(cache, key, payload, ttl);
}
