import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";
import { Networks } from "@stellar/stellar-sdk";

// The strict limiter is configured with max 0 under NODE_ENV=test, which
// rejects every request; bypass it like the other route suites do.
jest.unstable_mockModule("../src/middleware/rateLimiter.js", () => ({
  strictLimiter: (_req: any, _res: any, next: any) => next(),
  walletLookupLimiter: (_req: any, _res: any, next: any) => next(),
  generalLimiter: (_req: any, _res: any, next: any) => next(),
}));

const {
  resolveTokenMetadata,
  setTokenMetadataSimulatorForTests,
  clearTokenMetadataCache,
  TokenMetadataError,
} = await import("../src/utils/token-metadata.js");
const { default: tokenRoutes } = await import("../src/routes/tokens.js");

const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const NON_TOKEN = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const TESTNET_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const MAINNET_USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";

function buildApp() {
  const app = express();
  app.use("/api/tokens", tokenRoutes);
  return app;
}

describe("GET /api/tokens/:contractId (#957)", () => {
  const OLD_ENV = { ...process.env };

  beforeEach(() => {
    delete process.env.SOROBAN_NETWORK_PASSPHRASE;
    clearTokenMetadataCache();
    setTokenMetadataSimulatorForTests(null);
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
    clearTokenMetadataCache();
    setTokenMetadataSimulatorForTests(null);
  });

  it.each([
    ["testnet", Networks.TESTNET, TESTNET_USDC],
    ["mainnet", Networks.PUBLIC, MAINNET_USDC],
  ])("labels and verifies the known %s USDC contract (#1079)", async (_name, passphrase, contractId) => {
    process.env.SOROBAN_NETWORK_PASSPHRASE = passphrase;
    setTokenMetadataSimulatorForTests(async (_addr, method) =>
      method === "decimals" ? 7 : "USDC",
    );

    const res = await request(buildApp()).get(`/api/tokens/${contractId}`).expect(200);
    expect(res.body.data).toMatchObject({
      contractId,
      symbol: "USDC",
      label: "USD Coin (Stellar)",
      verified: true,
    });
  });

  // TOKEN is not a USDC contract; its symbol() only claims to be one (#1079).
  it("returns a spoofed USDC as unverified, with its raw symbol and cache headers", async () => {
    const simulate = jest.fn(async (_addr: string, method: string) => {
      if (method === "decimals") return 6;
      if (method === "symbol") return "USDC";
      if (method === "name") return "USD Coin";
      throw new Error("unexpected");
    });
    setTokenMetadataSimulatorForTests(simulate as any);

    const app = buildApp();
    const res = await request(app).get(`/api/tokens/${TOKEN}`).expect(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=3600");
    expect(res.body).toEqual({
      success: true,
      data: {
        contractId: TOKEN,
        symbol: "USDC",
        name: "USD Coin",
        decimals: 6,
        label: "Unknown Stellar Token",
        verified: false,
      },
    });
  });

  it("returns 404 when the contract is not a token", async () => {
    setTokenMetadataSimulatorForTests((async () => {
      throw new TokenMetadataError("missing");
    }) as any);
    const app = buildApp();
    const res = await request(app).get(`/api/tokens/${NON_TOKEN}`).expect(404);
    expect(res.body).toEqual({ success: false, error: "Token metadata not found for this contract" });
  });

  it("serves a cache hit without a second simulation", async () => {
    const simulate = jest.fn(async (_addr: string, method: string) => {
      if (method === "decimals") return 7;
      if (method === "symbol") return "XLM";
      if (method === "name") return "Stellar Lumens";
      throw new Error("unexpected");
    });
    // Prime the resolver cache directly.
    await resolveTokenMetadata(TOKEN, { simulate: simulate as any });
    expect(simulate).toHaveBeenCalled();

    // Route should answer from cache without invoking the test simulator again.
    setTokenMetadataSimulatorForTests((async () => {
      throw new Error("should not simulate on cache hit");
    }) as any);
    const app = buildApp();
    const res = await request(app).get(`/api/tokens/${TOKEN}`).expect(200);
    expect(res.body.data.decimals).toBe(7);
    expect(res.body.data.symbol).toBe("XLM");
  });
});
