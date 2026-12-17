/**
 * #1092: build-tx cache keys carry a digest of the arguments, not the
 * arguments themselves.
 */
import {
  buildTxCache,
  buildTxCacheKey,
  invalidateContractCaches,
  partialReleaseCacheKey,
  resetBuildTxCache,
} from "../src/routes/jobs/caches.js";
import { BUILD_TX_ALLOWED_METHODS } from "../src/schemas/jobs.js";

const CONTRACT_A = `C${"A".repeat(55)}`;
const CONTRACT_B = `C${"B".repeat(55)}`;
const SOURCE = `G${"A".repeat(55)}`;

/** Arguments that serialise to at least 60 KB. */
function largeArgs(last = "x"): unknown[] {
  return [...Array.from({ length: 60 }, () => ({ type: "string", value: "a".repeat(1024) })), last];
}

beforeEach(() => resetBuildTxCache());
afterAll(() => resetBuildTxCache());

describe("buildTxCacheKey (#1092)", () => {
  it("stays under 200 chars for a 60 KB argument list, for every allowed method", () => {
    expect(JSON.stringify(largeArgs()).length).toBeGreaterThan(60 * 1024);
    for (const method of BUILD_TX_ALLOWED_METHODS) {
      const key = buildTxCacheKey(CONTRACT_A, method, SOURCE, largeArgs());
      expect(key.length).toBeLessThan(200);
      expect(key.startsWith(`${CONTRACT_A}:${method}:${SOURCE}:`)).toBe(true);
    }
  });

  it("is deterministic and changes when a single argument value changes", () => {
    const key = buildTxCacheKey(CONTRACT_A, "fund", SOURCE, largeArgs("x"));
    expect(buildTxCacheKey(CONTRACT_A, "fund", SOURCE, largeArgs("x"))).toBe(key);
    expect(buildTxCacheKey(CONTRACT_A, "fund", SOURCE, largeArgs("y"))).not.toBe(key);
  });

  it("distinguishes argument type and order", () => {
    const keys = [[], [1, 2], [2, 1], ["1", 2]].map((args) =>
      buildTxCacheKey(CONTRACT_A, "fund", SOURCE, args),
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("is evicted by invalidateContractCaches for its own contract only", () => {
    const keyA1 = buildTxCacheKey(CONTRACT_A, "fund", SOURCE, largeArgs());
    const keyA2 = buildTxCacheKey(CONTRACT_A, "approve_milestone", SOURCE, [0]);
    const keyB = buildTxCacheKey(CONTRACT_B, "fund", SOURCE, largeArgs());
    for (const key of [keyA1, keyA2, keyB]) buildTxCache.set(key, "payload");

    invalidateContractCaches(CONTRACT_A);

    expect(buildTxCache.keys()).toEqual([keyB]);
  });
});

describe("partialReleaseCacheKey (#1092)", () => {
  it("ignores leading zeros, so padding cannot grow the key", () => {
    const key = partialReleaseCacheKey(CONTRACT_A, 0, "100", SOURCE);
    expect(partialReleaseCacheKey(CONTRACT_A, 0, "0".repeat(60_000) + "100", SOURCE)).toBe(key);
    expect(partialReleaseCacheKey(CONTRACT_A, 0, "10", SOURCE)).not.toBe(key);
  });
});
