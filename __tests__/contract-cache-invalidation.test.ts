// __tests__/contract-cache-invalidation.test.ts
//
// Per-contract cache key index (#1095): invalidateContractCaches must drop
// exactly one contract's entries in O(that contract's keys) work, without
// ever listing every key of the cache (`cache.keys()`), even with thousands
// of entries resident.
import { jest } from "@jest/globals";
import {
  whitelistCache,
  buildTxCache,
  invalidateContractCaches,
  resetWhitelistCache,
  resetBuildTxCache,
} from "../src/routes/jobs/caches.js";

const CONTRACT_A = "CACHETESTCONTRACTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1";
const CONTRACT_B = "CACHETESTCONTRACTBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2";

beforeEach(() => {
  resetWhitelistCache();
  resetBuildTxCache();
});

afterEach(() => {
  resetWhitelistCache();
  resetBuildTxCache();
});

describe("invalidateContractCaches — per-contract key index (#1095)", () => {
  it("drops one contract's 5,000 keys without listing any cache keys", () => {
    const cache = whitelistCache;
    const originalMaxKeys = cache.options.maxKeys;
    // Room for the fixture; node-cache throws ECACHEFULL past maxKeys.
    cache.options.maxKeys = 10_000;
    try {
      for (let i = 0; i < 5_000; i++) cache.set(`${CONTRACT_A}:key-${i}`, i);
      for (let i = 0; i < 25; i++) cache.set(`${CONTRACT_B}:key-${i}`, i);

      const keysSpy = jest.spyOn(cache, "keys");
      invalidateContractCaches(CONTRACT_A);

      // Invalidation walks the index, never the full key listing.
      expect(keysSpy).not.toHaveBeenCalled();
      keysSpy.mockRestore();

      expect(cache.get(`${CONTRACT_A}:key-0`)).toBeUndefined();
      expect(cache.get(`${CONTRACT_A}:key-2500`)).toBeUndefined();
      expect(cache.get(`${CONTRACT_A}:key-4999`)).toBeUndefined();

      for (let i = 0; i < 25; i++) expect(cache.get(`${CONTRACT_B}:key-${i}`)).toBe(i);
      expect(cache.keys()).toHaveLength(25);
    } finally {
      cache.options.maxKeys = originalMaxKeys;
    }
  });

  it("invalidates only the named contract across caches", () => {
    buildTxCache.set(`${CONTRACT_A}:tx`, { xdr: "AAAA" });
    whitelistCache.set(`${CONTRACT_A}:wl`, ["GABC"]);
    buildTxCache.set(`${CONTRACT_B}:tx`, { xdr: "BBBB" });

    invalidateContractCaches(CONTRACT_A);

    expect(buildTxCache.get(`${CONTRACT_A}:tx`)).toBeUndefined();
    expect(whitelistCache.get(`${CONTRACT_A}:wl`)).toBeUndefined();
    expect(buildTxCache.get(`${CONTRACT_B}:tx`)).toEqual({ xdr: "BBBB" });
  });

  it("keeps the index in step with manual deletes and overwrites", () => {
    whitelistCache.set(`${CONTRACT_A}:k1`, 1);
    whitelistCache.del(`${CONTRACT_A}:k1`);
    whitelistCache.set(`${CONTRACT_A}:k2`, 2);
    whitelistCache.set(`${CONTRACT_A}:k2`, 3); // overwrite

    invalidateContractCaches(CONTRACT_A);

    expect(whitelistCache.keys()).toHaveLength(0);

    // The bucket was dropped with its last key: a fresh set is indexed again.
    whitelistCache.set(`${CONTRACT_A}:k4`, 4);
    invalidateContractCaches(CONTRACT_A);
    expect(whitelistCache.get(`${CONTRACT_A}:k4`)).toBeUndefined();
  });

  it("is a no-op for a contract with no cached keys", () => {
    whitelistCache.set(`${CONTRACT_A}:wl`, ["GABC"]);

    expect(() => invalidateContractCaches(CONTRACT_B)).not.toThrow();
    expect(whitelistCache.get(`${CONTRACT_A}:wl`)).toEqual(["GABC"]);
  });
});
