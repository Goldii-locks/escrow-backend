import { jest } from "@jest/globals";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";

const RPC_TIMEOUT_MS = 200;
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

// An RPC that accepts the request and never answers.
let rpcRequests = 0;
const stalledRpc = createServer(() => {
  rpcRequests += 1;
});
await new Promise<void>((resolve) => stalledRpc.listen(0, "127.0.0.1", resolve));

// Both are read when soroban-call.ts loads, so set them before importing.
process.env.SOROBAN_RPC_URL = `http://127.0.0.1:${(stalledRpc.address() as AddressInfo).port}`;
process.env.RPC_TIMEOUT_MS = String(RPC_TIMEOUT_MS);

// Count constructions while keeping the real client and its timeout handling.
const actualRpc = await import("@stellar/stellar-sdk/rpc");
let serversConstructed = 0;
class CountingServer extends actualRpc.Server {
  constructor(...args: ConstructorParameters<typeof actualRpc.Server>) {
    super(...args);
    serversConstructed += 1;
  }
}
jest.unstable_mockModule("@stellar/stellar-sdk/rpc", () => ({
  ...actualRpc,
  Server: CountingServer,
}));

jest.unstable_mockModule("../src/middleware/rateLimiter.js", () => ({
  strictLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  walletLookupLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  generalLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { clearTokenMetadataCache, resolveTokenMetadata, TokenMetadataError } = await import(
  "../src/utils/token-metadata.js"
);
const { default: tokenRoutes } = await import("../src/routes/tokens.js");

describe("token metadata RPC timeout (#1075)", () => {
  beforeEach(() => {
    clearTokenMetadataCache();
    rpcRequests = 0;
  });

  afterAll(async () => {
    clearTokenMetadataCache();
    stalledRpc.closeAllConnections();
    await new Promise((resolve) => stalledRpc.close(resolve));
  });

  it("rejects once the configured timeout elapses on a stalled RPC", async () => {
    await expect(resolveTokenMetadata(TOKEN)).rejects.toThrow(TokenMetadataError);
    // The failure came from the stalled RPC, not from building the call.
    expect(rpcRequests).toBe(3);
  });

  it("makes GET /api/tokens/:contractId fail instead of hanging", async () => {
    const app = express();
    app.use("/api/tokens", tokenRoutes);

    // Without a request timeout this would exceed the deadline and throw.
    const res = await request(app)
      .get(`/api/tokens/${TOKEN}`)
      .timeout({ deadline: RPC_TIMEOUT_MS * 15 });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.success).toBe(false);
    expect(rpcRequests).toBe(3);
  });

  it("reuses the one shared Server for every view call", async () => {
    await expect(resolveTokenMetadata(TOKEN)).rejects.toThrow(TokenMetadataError);
    clearTokenMetadataCache();
    await expect(resolveTokenMetadata(TOKEN)).rejects.toThrow(TokenMetadataError);

    expect(rpcRequests).toBe(6);
    expect(serversConstructed).toBe(1);
  });
});
