import { createHash } from "node:crypto";
import NodeCache from "node-cache";
import { config } from "../../config.js";
import { safeCacheSet } from "../../utils/cache.js";

// ---------------------------------------------------------------------------
// Contract-key index (#1095)
// ---------------------------------------------------------------------------
// `invalidateContractCaches` runs once per contract of every inserted event
// batch, inside the poller's serialized write queue. Listing every key of
// five caches to find one contract's entries costs O(total keys) main-thread
// work per contract per batch, so each per-contract cache keeps a
// `contractId -> Set<cacheKey>` index instead. The index is driven by the
// cache's own `set` / `del` / `flush` events, which cover writes,
// overwrites, manual deletes, `flushAll()` and expiration (node-cache removes
// expired entries through `del()`), so it can never drift from the cache.
type ContractKeyIndex = Map<string, Set<string>>;

const contractKeyIndexes = new Map<NodeCache, ContractKeyIndex>();

/**
 * The contract a cache key belongs to: the `<contractId>` prefix of
 * `<contractId>:…` keys, or the whole key for the whitelist cache, which is
 * keyed by the bare contract id. Stellar contract ids are strkeys and never
 * contain a colon, so the split is unambiguous.
 */
function contractIdOfCacheKey(key: string): string {
  const sep = key.indexOf(":");
  return sep === -1 ? key : key.slice(0, sep);
}

/** Create a NodeCache that tracks which keys belong to which contract. */
function createContractIndexedCache(
  options: ConstructorParameters<typeof NodeCache>[0],
): NodeCache {
  const cache = new NodeCache(options);
  const index: ContractKeyIndex = new Map();
  contractKeyIndexes.set(cache, index);

  cache.on("set", (rawKey: string | number) => {
    const key = String(rawKey);
    const contractId = contractIdOfCacheKey(key);
    let keys = index.get(contractId);
    if (!keys) {
      keys = new Set<string>();
      index.set(contractId, keys);
    }
    keys.add(key);
  });

  cache.on("del", (rawKey: string | number) => {
    const key = String(rawKey);
    const contractId = contractIdOfCacheKey(key);
    const keys = index.get(contractId);
    if (!keys) return;
    keys.delete(key);
    // Drop empty buckets so an invalidated contract leaves no residue.
    if (keys.size === 0) index.delete(contractId);
  });

  // Every reset*Cache() helper calls flushAll(); start the index over too.
  cache.on("flush", () => index.clear());

  return cache;
}

export const WHITELIST_TTL = config.whitelistCacheTtlS;
export const whitelistCache = createContractIndexedCache({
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
export const claimAutoReleaseCache = createContractIndexedCache({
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
export const buildTxCache = createContractIndexedCache({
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
export const timeRemainingCache = createContractIndexedCache({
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
export const partialReleaseCache = createContractIndexedCache({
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
export const feePreviewCache = createContractIndexedCache({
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
 * contract (#934, #1095). The per-contract caches are keyed by
 * `<contractId>:…` (the whitelist cache by the bare contract id) and keep a
 * `contractId -> keys` index, so this is a map lookup plus targeted deletes —
 * never a `cache.keys()` scan of every entry.
 */
export function invalidateContractCaches(contractId: string): void {
  // Lets an in-flight build-tx notice it started before this invalidation.
  contractCacheGenerations.set(contractId, getContractCacheGeneration(contractId) + 1);
  for (const [cache, index] of contractKeyIndexes) {
    const keys = index.get(contractId);
    if (!keys || keys.size === 0) continue;
    // Copy first: `cache.del()` mutates the indexed set through the `del`
    // event handler above.
    for (const key of [...keys]) cache.del(key);
  }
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
 * produced txTOO_LATE. Validated at startup against the 120–300 s bounds
 * instead of being clamped silently (#1094).
 */
export const UNSIGNED_TX_TIMEOUT_S = config.unsignedTxTimeoutS;

/**
 * A cached unsigned XDR is only served while at least this many seconds of
 * its time bound remain; otherwise a fresh one is built. Read from the
 * centrally validated config (#1094).
 */
export const UNSIGNED_TX_MIN_REMAINING_S = config.unsignedTxMinRemainingS;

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
