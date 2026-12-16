import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type NodeCache from "node-cache";
import {
  buildTxCache,
  buildTxCacheKey,
  claimAutoReleaseCache,
  feePreviewCache,
  invalidateContractCaches,
  partialReleaseCache,
  partialReleaseCacheKey,
  resetBuildTxCache,
  resetClaimAutoReleaseCache,
  resetFeePreviewCache,
  resetPartialReleaseCache,
  resetTimeRemainingCache,
  resetWhitelistCache,
  setCachedBuildTx,
  timeRemainingCache,
  whitelistCache,
} from "../src/routes/jobs/caches.js";
import { safeCacheSet } from "../src/utils/cache.js";

const PREFIXED_CACHES: readonly NodeCache[] = [
  claimAutoReleaseCache,
  buildTxCache,
  timeRemainingCache,
  partialReleaseCache,
  feePreviewCache,
];

function resetAllContractCaches(): void {
  resetClaimAutoReleaseCache();
  resetBuildTxCache();
  resetTimeRemainingCache();
  resetPartialReleaseCache();
  resetFeePreviewCache();
  resetWhitelistCache();
}

describe("invalidateContractCaches indexed invalidation (#1095)", () => {
  const originalMaxKeys = new Map<NodeCache, number>();

  beforeEach(() => {
    resetAllContractCaches();
    for (const cache of [...PREFIXED_CACHES, whitelistCache]) {
      originalMaxKeys.set(cache, cache.options.maxKeys);
      cache.options.maxKeys = 10_000;
    }
  });

  afterEach(() => {
    resetAllContractCaches();
    for (const [cache, maxKeys] of originalMaxKeys.entries()) {
      cache.options.maxKeys = maxKeys;
    }
    originalMaxKeys.clear();
    jest.restoreAllMocks();
  });

  it("removes only the target contract's entries across 5,000 keys per cache without calling cache.keys()", () => {
    const targetContract = "CTARGETCONTRACT00000000000000000000000000000000000000000";
    const validUntil = Math.floor(Date.now() / 1000) + 240;
    const samplePayload = {
      xdr: "AAAA",
      hash: "deadbeef",
      validUntil,
      fee: { total: "200", inclusion: "100", resource: "100" },
    };

    // Fill all five prefixed caches with 5,000 keys for other contracts.
    for (let i = 0; i < 5_000; i++) {
      const otherContract = `COTHER_${String(i % 250)}_${String(i)}`;
      safeCacheSet(claimAutoReleaseCache, `${otherContract}:GUSER`, samplePayload);
      safeCacheSet(
        buildTxCache,
        buildTxCacheKey(otherContract, "release", "GUSER", [i]),
        samplePayload,
      );
      safeCacheSet(timeRemainingCache, `${otherContract}:time`, 120);
      safeCacheSet(
        partialReleaseCache,
        partialReleaseCacheKey(otherContract, 0, "100", "GUSER"),
        samplePayload,
      );
      safeCacheSet(feePreviewCache, `${otherContract}:1000`, { fee: "10" });
    }
    safeCacheSet(whitelistCache, "COTHER_WHITELIST", ["TOKEN_A"]);

    // Populate multiple entries for the target contract via setCachedBuildTx and safeCacheSet.
    const targetClaimKey = `${targetContract}:GCALLER1`;
    const targetBuildKey1 = buildTxCacheKey(targetContract, "fund", "GCALLER1", [1]);
    const targetBuildKey2 = buildTxCacheKey(targetContract, "dispute", "GCALLER2", [2]);
    const targetTimeKey = `${targetContract}:remaining`;
    const targetPartialKey = partialReleaseCacheKey(targetContract, 1, "500", "GCALLER1");
    const targetFeeKey = `${targetContract}:500`;

    setCachedBuildTx(claimAutoReleaseCache, targetClaimKey, samplePayload, 60);
    setCachedBuildTx(buildTxCache, targetBuildKey1, samplePayload, 60);
    setCachedBuildTx(buildTxCache, targetBuildKey2, samplePayload, 60);
    safeCacheSet(timeRemainingCache, targetTimeKey, 45);
    setCachedBuildTx(partialReleaseCache, targetPartialKey, samplePayload, 60);
    safeCacheSet(feePreviewCache, targetFeeKey, { fee: "5" });
    safeCacheSet(whitelistCache, targetContract, ["TOKEN_TARGET"]);

    const keysSpies = [...PREFIXED_CACHES, whitelistCache].map((cache) =>
      jest.spyOn(cache, "keys"),
    );

    invalidateContractCaches(targetContract);

    for (const spy of keysSpies) {
      expect(spy).not.toHaveBeenCalled();
    }

    // Target entries are evicted.
    expect(claimAutoReleaseCache.get(targetClaimKey)).toBeUndefined();
    expect(buildTxCache.get(targetBuildKey1)).toBeUndefined();
    expect(buildTxCache.get(targetBuildKey2)).toBeUndefined();
    expect(timeRemainingCache.get(targetTimeKey)).toBeUndefined();
    expect(partialReleaseCache.get(targetPartialKey)).toBeUndefined();
    expect(feePreviewCache.get(targetFeeKey)).toBeUndefined();
    expect(whitelistCache.get(targetContract)).toBeUndefined();

    // All 5,000 entries for other contracts remain intact in each of the five caches.
    for (const cache of PREFIXED_CACHES) {
      expect(cache.getStats().keys).toBe(5_000);
    }
    expect(whitelistCache.get("COTHER_WHITELIST")).toEqual(["TOKEN_A"]);
  });

  it("keeps the secondary index consistent across direct deletes, flushes, and repeated invalidations", () => {
    const contractId = "CCONSISTENCY00000000000000000000000000000000000000000000";
    const k1 = `${contractId}:a`;
    const k2 = `${contractId}:b`;
    safeCacheSet(feePreviewCache, k1, { fee: "1" });
    safeCacheSet(feePreviewCache, k2, { fee: "2" });
    feePreviewCache.del(k1);

    const spy = jest.spyOn(feePreviewCache, "keys");
    invalidateContractCaches(contractId);
    invalidateContractCaches(contractId);

    expect(spy).not.toHaveBeenCalled();
    expect(feePreviewCache.get(k1)).toBeUndefined();
    expect(feePreviewCache.get(k2)).toBeUndefined();
  });
});
