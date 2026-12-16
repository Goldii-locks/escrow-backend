/**
 * Tests for Issue #1067: Strict validation of CONTRACT_ID using
 * StrKey.isValidContract.
 *
 * Verifies that:
 * - A valid C... contract ID (56-char strkey) is accepted.
 * - A G... account address is rejected.
 * - A 55-character string is rejected.
 * - A string with internal whitespace is rejected.
 * - An empty/unset CONTRACT_ID is accepted (the field is optional).
 */
import { StrKey } from "@stellar/stellar-sdk";

// Generate a valid 56-char contract strkey from 32 random bytes.
// Using a fixed seed so the test is deterministic.
const RAW_32 = Buffer.alloc(32, 0x42);
const VALID_CONTRACT_ID = StrKey.encodeContract(RAW_32);

describe("config.contractId validation (#1067)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("accepts a valid C... contract ID", async () => {
    process.env.CONTRACT_ID = VALID_CONTRACT_ID;
    const { config } = await import("../src/config.js");
    expect(() => config.contractId).not.toThrow();
    expect(config.contractId).toBe(VALID_CONTRACT_ID);
  });

  it("accepts an empty CONTRACT_ID (feature is optional)", async () => {
    delete process.env.CONTRACT_ID;
    const { config } = await import("../src/config.js");
    expect(config.contractId).toBe("");
  });

  it("rejects a G... account address", async () => {
    // A well-known valid G... account address (not a contract).
    process.env.CONTRACT_ID = "GBWMCCC3NHSKLAOJDBKKYW7SSH2PFTTNVFKWKPKNTGXQA3LFZBQEIQVB";
    const { config } = await import("../src/config.js");
    expect(() => config.contractId).toThrow(/CONTRACT_ID/);
  });

  it("rejects a 55-character string (too short)", async () => {
    process.env.CONTRACT_ID = VALID_CONTRACT_ID.slice(0, 55);
    const { config } = await import("../src/config.js");
    expect(() => config.contractId).toThrow(/CONTRACT_ID/);
  });

  it("rejects a string with internal whitespace", async () => {
    // Insert a space into an otherwise valid ID.
    process.env.CONTRACT_ID = VALID_CONTRACT_ID.slice(0, 10) + " " + VALID_CONTRACT_ID.slice(11);
    const { config } = await import("../src/config.js");
    expect(() => config.contractId).toThrow(/CONTRACT_ID/);
  });

  it("rejects a malformed/random string", async () => {
    process.env.CONTRACT_ID = "not-a-valid-contract-id";
    const { config } = await import("../src/config.js");
    expect(() => config.contractId).toThrow(/CONTRACT_ID/);
  });

  it("validateConfigAtStartup catches an invalid CONTRACT_ID", async () => {
    process.env.CONTRACT_ID = "GBWMCCC3NHSKLAOJDBKKYW7SSH2PFTTNVFKWKPKNTGXQA3LFZBQEIQVB";
    const { validateConfigAtStartup } = await import("../src/config.js");
    expect(() => validateConfigAtStartup()).toThrow(/CONTRACT_ID/);
  });
});
