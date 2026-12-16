import { Asset, Networks } from "@stellar/stellar-sdk";
import {
  DEFAULT_TOKEN_DECIMALS,
  DEFAULT_TOKEN_LABEL,
  KNOWN_TOKEN_CONTRACTS,
  TOKEN_LABEL_OVERRIDES,
  TokenMetadataError,
  clearTokenMetadataCache,
  formatTokenAmount,
  formatTokenAmountSync,
  getCachedTokenMetadata,
  getTickerLabel,
  getTokenDecimals,
  getTokenLabel,
  getTokenSymbol,
  isKnownTokenSymbol,
  isVerifiedToken,
  normalizeTokenSymbol,
  resolveTokenMetadata,
  setTokenMetadataSimulatorForTests,
  toTokenUnits,
  type TokenMetadataViewMethod,
} from "../src/utils/token-metadata.js";

const TOKEN_ADDRESS = "CTOKENCONTRACTADDRESS0000000000000000000000000000";
const OTHER_TOKEN_ADDRESS = "COTHERTOKENCONTRACTADDRESS000000000000000000000";

// Circle's USDC issuers:
// https://developers.circle.com/stablecoins/usdc-contract-addresses
const USDC_ISSUERS: Record<string, string> = {
  [Networks.TESTNET]: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  [Networks.PUBLIC]: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};
const usdcContract = (passphrase: string): string =>
  new Asset("USDC", USDC_ISSUERS[passphrase]).contractId(passphrase);

function simulator(
  responses: Partial<Record<TokenMetadataViewMethod, unknown>>,
  calls: string[] = []
): (address: string, method: TokenMetadataViewMethod) => Promise<unknown> {
  return async (_address: string, method: TokenMetadataViewMethod) => {
    calls.push(method);
    const value = responses[method];
    if (value instanceof Error) throw value;
    return value;
  };
}

describe("token metadata registry (#699)", () => {
  const OLD_ENV = { ...process.env };

  beforeEach(() => {
    delete process.env.SOROBAN_NETWORK_PASSPHRASE;
    clearTokenMetadataCache();
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
    setTokenMetadataSimulatorForTests(null);
    clearTokenMetadataCache();
  });

  describe("resolveTokenMetadata", () => {
    it("resolves symbol, decimals and name from the SEP-41 view calls", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 7, symbol: "USDC", name: "USD Coin" }),
      );

      const metadata = await resolveTokenMetadata(TOKEN_ADDRESS);

      expect(metadata).toEqual({
        address: TOKEN_ADDRESS,
        symbol: "USDC",
        decimals: 7,
        name: "USD Coin",
      });
    });

    it("uses the on-chain decimals, not an assumed precision", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 6, symbol: "USDC", name: "USD Coin" }),
      );

      await expect(getTokenDecimals(TOKEN_ADDRESS)).resolves.toBe(6);
    });

    it("caches the resolved metadata instead of simulating again", async () => {
      const calls: string[] = [];
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 7, symbol: "USDC", name: "USD Coin" }, calls),
      );

      const first = await resolveTokenMetadata(TOKEN_ADDRESS);
      const second = await resolveTokenMetadata(TOKEN_ADDRESS);

      expect(second).toBe(first);
      expect(calls).toHaveLength(3); // decimals(), symbol(), name() – once
    });

    it("keeps separate cache entries per token address", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 6, symbol: "USDC", name: "USD Coin" }),
      );

      await resolveTokenMetadata(TOKEN_ADDRESS);
      await expect(getTokenDecimals(OTHER_TOKEN_ADDRESS)).resolves.toBe(6);
    });

    it("falls back to the contract's display label when name() is empty", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 7, symbol: "USDC", name: "" }),
      );

      const known = await resolveTokenMetadata(usdcContract(Networks.TESTNET));
      expect(known.name).toBe(TOKEN_LABEL_OVERRIDES.USDC);

      // A contract that only claims to be USDC must not get USDC's name (#1079).
      const spoofed = await resolveTokenMetadata(TOKEN_ADDRESS);
      expect(spoofed.name).toBe(DEFAULT_TOKEN_LABEL);
      expect(spoofed.symbol).toBe("USDC");
    });

    it("throws when decimals() cannot be simulated", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: new Error("contract error") }),
      );

      await expect(resolveTokenMetadata(TOKEN_ADDRESS)).rejects.toBeInstanceOf(
        TokenMetadataError,
      );
    });

    it("rejects an out-of-range decimals value", async () => {
      setTokenMetadataSimulatorForTests(simulator({ decimals: 99 }));

      await expect(resolveTokenMetadata(TOKEN_ADDRESS)).rejects.toBeInstanceOf(
        TokenMetadataError,
      );
    });

    it("requires a token address", async () => {
      await expect(resolveTokenMetadata("  ")).rejects.toBeInstanceOf(
        TokenMetadataError,
      );
    });
  });

  describe("cache accessors", () => {
    it("returns null for a token that was never resolved", () => {
      expect(getCachedTokenMetadata(TOKEN_ADDRESS)).toBeNull();
    });

    it("exposes the cached metadata after a resolution", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 7, symbol: "XLM", name: "Stellar Lumens" }),
      );

      await resolveTokenMetadata(TOKEN_ADDRESS);

      expect(getCachedTokenMetadata(TOKEN_ADDRESS)?.symbol).toBe("XLM");
    });
  });

  describe("formatting", () => {
    it("formats raw amounts with the on-chain precision", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 6, symbol: "USDC", name: "USD Coin" }),
      );

      await expect(formatTokenAmount(1_500_000n, TOKEN_ADDRESS)).resolves.toBe(
        "1.5",
      );
      await expect(formatTokenAmount(1_500_000n, TOKEN_ADDRESS, {
        fixedScale: true,
      })).resolves.toBe("1.500000");
    });

    it("uses the cached precision for the synchronous helper", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 6, symbol: "USDC", name: "USD Coin" }),
      );

      await resolveTokenMetadata(TOKEN_ADDRESS);

      expect(formatTokenAmountSync(1_500_000n, TOKEN_ADDRESS)).toBe("1.5");
    });

    it("falls back to the Stellar-native precision when nothing is cached", () => {
      expect(formatTokenAmountSync(10_000_000n, TOKEN_ADDRESS)).toBe("1");
      expect(DEFAULT_TOKEN_DECIMALS).toBe(7);
    });

    it("converts human amounts into raw units", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 6, symbol: "USDC", name: "USD Coin" }),
      );

      await expect(toTokenUnits("1.5", TOKEN_ADDRESS)).resolves.toBe(1_500_000n);
    });

    it("rejects human amounts that exceed the token precision", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 6, symbol: "USDC", name: "USD Coin" }),
      );

      await expect(toTokenUnits("1.0000001", TOKEN_ADDRESS)).rejects.toThrow();
    });
  });

  describe("label overrides", () => {
    it("labels bare tickers from a single static table", () => {
      expect(getTickerLabel("USDC")).toBe("USD Coin (Stellar)");
      expect(getTickerLabel("usdc")).toBe("USD Coin (Stellar)");
      expect(getTickerLabel("NOT_A_TOKEN")).toBe(DEFAULT_TOKEN_LABEL);
    });

    it("lists exactly the contracts derived from Circle's USDC issuers (#1079)", () => {
      expect(KNOWN_TOKEN_CONTRACTS).toEqual({
        [Networks.TESTNET]: { [usdcContract(Networks.TESTNET)]: "USDC" },
        [Networks.PUBLIC]: { [usdcContract(Networks.PUBLIC)]: "USDC" },
      });
    });

    it("verifies a contract only on its own network (#1079)", () => {
      const testnetUsdc = usdcContract(Networks.TESTNET);
      const mainnetUsdc = usdcContract(Networks.PUBLIC);

      expect(isVerifiedToken(testnetUsdc)).toBe(true);
      expect(getTokenLabel(testnetUsdc)).toBe("USD Coin (Stellar)");
      expect(isVerifiedToken(mainnetUsdc)).toBe(false);
      expect(getTokenLabel(mainnetUsdc)).toBe(DEFAULT_TOKEN_LABEL);

      process.env.SOROBAN_NETWORK_PASSPHRASE = Networks.PUBLIC;
      expect(isVerifiedToken(mainnetUsdc)).toBe(true);
      expect(getTokenLabel(mainnetUsdc)).toBe("USD Coin (Stellar)");
      expect(isVerifiedToken(testnetUsdc)).toBe(false);

      process.env.SOROBAN_NETWORK_PASSPHRASE = "Some Custom Network ; 2026";
      expect(isVerifiedToken(mainnetUsdc)).toBe(false);
    });

    it("never verifies a ticker or an inherited property name (#1079)", () => {
      for (const value of ["USDC", "constructor", TOKEN_ADDRESS]) {
        expect(isVerifiedToken(value)).toBe(false);
        expect(getTokenLabel(value)).toBe(DEFAULT_TOKEN_LABEL);
      }
    });

    it("knows which symbols have a label override", () => {
      expect(isKnownTokenSymbol("XLM")).toBe(true);
      expect(isKnownTokenSymbol("constructor")).toBe(false);
      expect(isKnownTokenSymbol("toString")).toBe(false);
    });

    it("normalises ticker symbols", () => {
      expect(normalizeTokenSymbol("  usdc ")).toBe("USDC");
      expect(normalizeTokenSymbol("TOO-LONG-ASSET-CODE")).toBe("");
      expect(normalizeTokenSymbol(undefined)).toBe("");
    });
  });

  describe("symbol resolution", () => {
    it("returns the simulated symbol", async () => {
      setTokenMetadataSimulatorForTests(
        simulator({ decimals: 7, symbol: "EURC", name: "Euro Coin" }),
      );

      await expect(getTokenSymbol(TOKEN_ADDRESS)).resolves.toBe("EURC");
    });
  });
});
