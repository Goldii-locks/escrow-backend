import { jest } from "@jest/globals";
import http from "http";
import type { AddressInfo } from "net";
import type { EventDbRow } from "../src/indexer/db.js";
import { deliverToUrl } from "../src/indexer/webhook-delivery.js";
import type { LookupAddress, LookupFn } from "../src/utils/webhook-url-guard.js";

/**
 * #1133: when the delivery-time lookup fails or times out, no request may be
 * made, because fetch would otherwise resolve the name again without the pin.
 */

jest.setTimeout(20_000);

const LOOPBACK: LookupAddress = { address: "127.0.0.1", family: 4 };

const event: EventDbRow = {
  id: 1,
  contract_id: "CA3D5K7UXYZ123456789012345678901234567890123456789012345678901",
  event_type: "funded",
  ledger_sequence: 100,
  timestamp: 1000,
  data_json: JSON.stringify({ client: "GCLIENT" }),
  created_at: "2026-01-01T00:00:00Z",
} as EventDbRow;

let server: http.Server;
let port: number;
let requests: number;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    req.on("end", () => res.end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

beforeEach(() => {
  requests = 0;
  delete process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
  process.env.WEBHOOK_TIMEOUT_MS = "1500";
});

afterAll(async () => {
  delete process.env.WEBHOOK_TIMEOUT_MS;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("webhook delivery when the DNS lookup fails (#1133)", () => {
  it("makes no request when the lookup never settles", async () => {
    const lookup: LookupFn = () => new Promise<LookupAddress[]>(() => {});

    const outcome = await deliverToUrl(`http://stall.test:${port}/hook`, event, undefined, {
      lookup,
      dnsTimeoutMs: 50,
    });

    expect(outcome).toMatchObject({ ok: false, errorCode: "BLOCKED_URL" });
    expect(requests).toBe(0);
  });

  it("makes no request when the lookup throws", async () => {
    const lookup: LookupFn = async () => {
      throw Object.assign(new Error("SERVFAIL"), { code: "ESERVFAIL" });
    };

    const outcome = await deliverToUrl(`http://fail.test:${port}/hook`, event, undefined, {
      lookup,
    });

    expect(outcome).toMatchObject({ ok: false, errorCode: "BLOCKED_URL" });
    expect(requests).toBe(0);
  });

  it("does not resolve again after a slow first answer", async () => {
    const calls: string[] = [];
    const lookup: LookupFn = (hostname) => {
      calls.push(hostname);
      if (calls.length === 1) {
        return new Promise<LookupAddress[]>((resolve) =>
          setTimeout(() => resolve([LOOPBACK]), 500).unref()
        );
      }
      return Promise.resolve([LOOPBACK]);
    };

    const outcome = await deliverToUrl(`http://slow.test:${port}/hook`, event, undefined, {
      lookup,
      dnsTimeoutMs: 50,
    });

    expect(outcome).toMatchObject({ ok: false, errorCode: "BLOCKED_URL" });
    expect(calls).toEqual(["slow.test"]);
    expect(requests).toBe(0);
  });
});
