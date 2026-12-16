/**
 * Tests for Issue #1070: Strict parsing of TRUST_PROXY_HOPS.
 *
 * Verifies that "0x2", "1e0", "2.0", and "-1" are rejected, while "0", "1",
 * and "2" behave as expected. These values previously slipped through
 * Number()/Number.isInteger() coercion.
 */
import { resolveTrustProxy } from "../src/utils/trust-proxy.js";

describe("resolveTrustProxy strict parsing (#1070)", () => {
  describe("rejected values", () => {
    it.each([
      ["0x2", "hex literal"],
      ["1e0", "scientific notation"],
      ["2.0", "float"],
      ["-1", "negative number"],
      ["+1", "explicit positive sign"],
      ["1.5", "non-integer float"],
      ["0x0", "hex zero"],
    ])('rejects "%s" (%s)', (value, _description) => {
      expect(() => resolveTrustProxy({ TRUST_PROXY_HOPS: value })).toThrow(/TRUST_PROXY_HOPS/);
    });
  });

  describe("accepted values", () => {
    it('"0" disables trust proxy (returns false)', () => {
      expect(resolveTrustProxy({ TRUST_PROXY_HOPS: "0" })).toBe(false);
    });

    it('"1" enables one hop', () => {
      expect(resolveTrustProxy({ TRUST_PROXY_HOPS: "1" })).toBe(1);
    });

    it('"2" enables two hops', () => {
      expect(resolveTrustProxy({ TRUST_PROXY_HOPS: "2" })).toBe(2);
    });
  });
});
