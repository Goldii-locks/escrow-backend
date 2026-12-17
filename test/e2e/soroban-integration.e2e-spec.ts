/**
 * Soroban E2E integration suite (#684).
 *
 * Drives the real backend process against a local quickstart network with the
 * compiled escrow contract deployed (see global-setup.ts). Unlike the unit
 * suites under __tests__/, nothing here is mocked: build-tx, submit, the
 * indexer poller and the get_job simulation all hit real RPC and real SDK
 * shapes.
 *
 * Run with `npm run test:e2e`; see CONTRIBUTING.md for prerequisites.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  scValToNative,
  type Transaction,
} from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import {
  STATE_FILE,
  invokeContract,
  loadConfig,
  rpcServer,
  sleep,
  waitFor,
  type E2EState,
} from "./soroban-network.js";

const PORT = Number(process.env.E2E_BACKEND_PORT ?? "3101");
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ADMIN_API_KEY = "e2e-admin-key";

const AUTO_RELEASE_DAYS = 7;

const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as E2EState;
const admin = Keypair.fromSecret(state.adminSecret);
const client = Keypair.fromSecret(state.clientSecret);
const freelancer = Keypair.fromSecret(state.freelancerSecret);
const arbiter = Keypair.fromSecret(state.arbiterSecret);
const MILESTONE_AMOUNTS = state.milestoneAmounts;
const server = rpcServer(state.rpcUrl);

type ApiResult = { status: number; body: any };

async function api(
  method: "GET" | "POST",
  route: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResult> {
  const res = await fetch(`${BASE_URL}${route}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

let backend: ChildProcess;
let backendLog = "";
let dataDir: string;

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "escrow-e2e-db-"));
  const chainHead = (await server.getLatestLedger()).sequence;

  backend = spawn(process.execPath, ["--loader", "ts-node/esm", "src/index.ts"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    env: {
      ...process.env,
      NODE_ENV: "development",
      TS_NODE_TRANSPILE_ONLY: "true",
      PORT: String(PORT),
      DB_PATH: path.join(dataDir, "escrow.db"),
      CONTRACT_ID: state.contractId,
      FACTORY_CONTRACT_ID: state.factoryContractId,
      DEPLOYER_ADDRESS: admin.publicKey(),
      SOROBAN_RPC_URL: state.rpcUrl,
      SOROBAN_NETWORK_PASSPHRASE: state.networkPassphrase,
      ADMIN_API_KEY,
      // Index quickly, and never serve a stale empty by-wallet page.
      // The lifecycle tests submit and build far more transactions per minute
      // than the production per-route limits (e.g. 5 submits/min) allow.
      SUBMIT_RATE_MAX: "1000",
      BUILD_TX_RATE_MAX: "1000",
      PARTIAL_RELEASE_RATE_MAX: "1000",
      CLAIM_AUTO_RELEASE_RATE_MAX: "1000",
      JOB_CONTRACT_RATE_MAX: "1000",
      POLL_INTERVAL_MS: "1000",
      JOBS_BY_WALLET_CACHE_TTL_S: "1",
      // The constructor's init event predates the backend; import it through
      // the startup historical backfill.
      LEDGER_RANGE_START: String(state.deployLedger),
      LEDGER_RANGE_END: String(chainHead),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  backend.stdout?.on("data", (chunk) => (backendLog += chunk));
  backend.stderr?.on("data", (chunk) => (backendLog += chunk));

  try {
    await waitFor(
      "backend /health",
      async () => ((await fetch(`${BASE_URL}/health`)).ok ? true : undefined),
      60_000,
    );
  } catch (err) {
    throw new Error(`${(err as Error).message}\n--- backend output ---\n${backendLog}`);
  }
});

afterAll(() => {
  backend?.kill();
  // Set E2E_BACKEND_LOG to keep the backend's output for debugging.
  if (process.env.E2E_BACKEND_LOG) fs.writeFileSync(process.env.E2E_BACKEND_LOG, backendLog);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** GET /api/jobs/:contractId, with the parties and milestones it should report. */
async function expectJob(funded: boolean): Promise<void> {
  const { status, body } = await api("GET", `/api/jobs/${state.contractId}`);
  expect(status).toBe(200);
  // toMatchObject: the response also carries per-milestone fields (specHash,
  // releasedAmount, deliverable, ...) and autoReleaseSeconds that this test does
  // not pin down.
  expect(body).toMatchObject({
    success: true,
    data: {
      id: state.contractId,
      client: state.client,
      freelancer: state.freelancer,
      arbiter: state.arbiter,
      token: state.tokenContractId,
      funded,
      milestones: MILESTONE_AMOUNTS.map((amount, index) => ({
        index,
        amount,
        status: "Pending",
      })),
    },
  });
}

describe("Soroban quickstart E2E: draft → index → build-tx → sign → submit → read", () => {
  let unsignedXdr: string;
  let signedXdr: string;
  let txHash: string;

  it("POST /api/jobs/create-job-draft validates and echoes the draft", async () => {
    const { status, body } = await api("POST", "/api/jobs/create-job-draft", {
      client: state.client,
      freelancer: state.freelancer,
      arbiter: state.arbiter,
      token: state.tokenContractId,
      autoReleaseDays: AUTO_RELEASE_DAYS,
      milestones: MILESTONE_AMOUNTS.map((amount) => ({ amount })),
    });

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      status: "draft",
      client: state.client,
      freelancer: state.freelancer,
      arbiter: state.arbiter,
      token: state.tokenContractId,
    });
  });

  it("the poller indexes the constructor's init event and GET /by-wallet returns the job", async () => {
    const job = await waitFor(
      "indexer to surface the job for the client wallet",
      async () => {
        const { body } = await api("GET", `/api/jobs/by-wallet/${state.client}`);
        return body?.data?.jobs?.find(
          (j: { contract_id: string }) => j.contract_id === state.contractId,
        );
      },
      90_000,
      2_000,
    );

    expect(job).toMatchObject({ contract_id: state.contractId, role: "client" });

    const { status, body } = await api("GET", "/api/admin/indexer-status", undefined, {
      "x-api-key": ADMIN_API_KEY,
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.totalEvents).toBeGreaterThan(0);
  });

  it("GET /api/jobs/:contractId returns the on-chain parties and an unfunded escrow", async () => {
    await expectJob(false);
  });

  it("POST /api/jobs/build-tx returns a fund XDR in the data envelope", async () => {
    const { status, body } = await api("POST", "/api/jobs/build-tx", {
      contractId: state.contractId,
      method: "fund",
      sourceAddress: client.publicKey(),
      args: [{ type: "address", value: client.publicKey() }],
    });

    expect(status).toBe(200);
    // build-tx also mirrors `xdr` at the top level for older clients.
    expect(body).toMatchObject({ success: true, data: { xdr: expect.any(String) } });
    unsignedXdr = body.data.xdr;
  });

  it("signs the transaction XDR with the client test keypair", () => {
    const tx = TransactionBuilder.fromXDR(unsignedXdr, state.networkPassphrase) as Transaction;
    expect(tx.source).toBe(client.publicKey());
    tx.sign(client);
    signedXdr = tx.toXDR();
    expect(tx.signatures).toHaveLength(1);
  });

  it("POST /api/jobs/submit relays the signed transaction", async () => {
    const { status, body } = await api("POST", "/api/jobs/submit", {
      signedXdr,
      sourceAddress: client.publicKey(),
    });

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.status).not.toBe("ERROR");
    expect(typeof body.data.hash).toBe("string");
    txHash = body.data.hash;
  });

  it("the transaction is applied on-chain", async () => {
    const result = await server.pollTransaction(txHash, { attempts: 60 });
    expect(result.status).toBe(Api.GetTransactionStatus.SUCCESS);
  });

  it("GET /api/jobs/:contractId reports the escrow as funded once the fund event is indexed", async () => {
    // Job state is cached until the poller indexes the `fund` event and
    // invalidates it.
    await waitFor(
      "GET /api/jobs/:contractId to report funded",
      async () => {
        const { body } = await api("GET", `/api/jobs/${state.contractId}`);
        return body?.data?.funded === true ? true : undefined;
      },
      60_000,
      1_000,
    );
    await expectJob(true);
  });
});

describe("Soroban quickstart E2E: create an escrow through escrow-factory", () => {
  let signedXdr: string;
  let escrowId: string;

  it("GET /api/jobs/:factoryId/whitelist lists the tokens the factory allows", async () => {
    const { status, body } = await api("GET", `/api/jobs/${state.factoryContractId}/whitelist`);
    expect(status).toBe(200);
    expect(body.data.tokens).toEqual([state.tokenContractId]);
  });

  it("build-tx create_escrow → client signs → submit deploys and initialises a new escrow", async () => {
    // The arguments the frontend's create page sends.
    const built = await api("POST", "/api/jobs/build-tx", {
      contractId: state.factoryContractId,
      method: "create_escrow",
      sourceAddress: client.publicKey(),
      args: [
        { type: "address", value: state.client },
        { type: "address", value: state.freelancer },
        { type: "address", value: state.arbiter },
        { type: "address", value: state.tokenContractId },
        { type: "u64", value: String(AUTO_RELEASE_DAYS * 86_400) },
        { type: "vec", value: MILESTONE_AMOUNTS.map((value) => ({ type: "i128", value })) },
        { type: "vec", value: MILESTONE_AMOUNTS.map(() => ({ type: "bytes", value: "00".repeat(32) })) },
        {
          type: "struct",
          value: {
            funding_mode: { type: "enum", value: "Upfront" },
            dispute_timeout_seconds: { type: "u64", value: String(30 * 86_400) },
            arbiter_fee_bps: { type: "u32", value: 0 },
          },
        },
        { type: "bytes", value: randomBytes(32).toString("hex") },
      ],
    });
    expect(built.status).toBe(200);

    const tx = TransactionBuilder.fromXDR(built.body.data.xdr, state.networkPassphrase) as Transaction;
    tx.sign(client);
    signedXdr = tx.toXDR();

    const submitted = await api("POST", "/api/jobs/submit", {
      signedXdr,
      sourceAddress: client.publicKey(),
    });
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.status).not.toBe("ERROR");

    const result = await server.pollTransaction(submitted.body.data.hash, { attempts: 60 });
    expect(result.status).toBe(Api.GetTransactionStatus.SUCCESS);
    if (result.status !== Api.GetTransactionStatus.SUCCESS || !result.returnValue) {
      throw new Error("create_escrow returned no escrow address");
    }
    escrowId = Address.fromScVal(result.returnValue).toString();
    expect(escrowId).toMatch(/^C[A-Z2-7]{55}$/);
    expect(escrowId).not.toBe(state.contractId);
  });

  it("the indexer registers the new escrow from the factory's created event", async () => {
    const job = await waitFor(
      "indexer to surface the factory-created escrow for the client wallet",
      async () => {
        const { body } = await api("GET", `/api/jobs/by-wallet/${state.client}`);
        return body?.data?.jobs?.find((j: { contract_id: string }) => j.contract_id === escrowId);
      },
      90_000,
      2_000,
    );
    expect(job).toMatchObject({ contract_id: escrowId, role: "client" });
  });

  it("GET /api/jobs/:contractId reads the new escrow's parties and milestones", async () => {
    const { status, body } = await api("GET", `/api/jobs/${escrowId}`);
    expect(status).toBe(200);
    expect(body.data).toMatchObject({
      id: escrowId,
      client: state.client,
      freelancer: state.freelancer,
      arbiter: state.arbiter,
      token: state.tokenContractId,
      funded: false,
      milestones: MILESTONE_AMOUNTS.map((amount, index) => ({ index, amount, status: "Pending" })),
    });
  });
});

// ---------------------------------------------------------------------------
// Job lifecycle after funding (#938). Every step asserts the HTTP response and
// the event the indexer records for that transaction.
// ---------------------------------------------------------------------------

type BuildArg = { type: string; value: unknown };

/** Sign `xdr` with `signer`, relay it through /submit and wait for it to apply. */
async function signAndSubmit(xdr: string, signer: Keypair): Promise<string> {
  const tx = TransactionBuilder.fromXDR(xdr, state.networkPassphrase) as Transaction;
  tx.sign(signer);
  const submitted = await api("POST", "/api/jobs/submit", {
    signedXdr: tx.toXDR(),
    sourceAddress: signer.publicKey(),
  });
  expect(submitted.status).toBe(200);
  expect(submitted.body.data.status).not.toBe("ERROR");
  const hash: string = submitted.body.data.hash;
  const result = await server.pollTransaction(hash, { attempts: 60 });
  expect(result.status).toBe(Api.GetTransactionStatus.SUCCESS);
  return hash;
}

/** POST /build-tx for `method`, then sign and submit; returns the tx hash. */
async function callThroughBackend(
  contractId: string,
  method: string,
  signer: Keypair,
  args: BuildArg[],
): Promise<string> {
  const built = await api("POST", "/api/jobs/build-tx", {
    contractId,
    method,
    sourceAddress: signer.publicKey(),
    args,
  });
  expect(built.status).toBe(200);
  expect(built.body.success).toBe(true);
  return signAndSubmit(built.body.data.xdr, signer);
}

/** Wait until GET /:contractId/history holds `eventType` for transaction `txHash`. */
async function expectIndexedEvent(
  contractId: string,
  eventType: string,
  txHash: string,
): Promise<void> {
  const event = await waitFor(
    `indexed "${eventType}" event for ${txHash}`,
    async () => {
      const { status, body } = await api("GET", `/api/jobs/${contractId}/history?limit=100`);
      if (status !== 200) return undefined;
      return body.data.events.find(
        (e: { eventType: string; txHash: string | null }) =>
          e.eventType === eventType && e.txHash === txHash,
      );
    },
    60_000,
    1_000,
  );
  expect(event).toBeDefined();
}

/** Wait until GET /:contractId reports `status` for milestone `index`. */
async function expectMilestoneStatus(
  contractId: string,
  index: number,
  status: string,
): Promise<void> {
  await waitFor(
    `milestone ${index} to be ${status}`,
    async () => {
      const { body } = await api("GET", `/api/jobs/${contractId}`);
      return body?.data?.milestones?.[index]?.status === status ? true : undefined;
    },
    60_000,
    1_000,
  );
  const { status: http, body } = await api("GET", `/api/jobs/${contractId}`);
  expect(http).toBe(200);
  expect(body.data.milestones[index].status).toBe(status);
}

/** The escrow token (native SAC) balance of `holder`, read by simulation. */
async function tokenBalance(holder: string): Promise<bigint> {
  const account = await server.getAccount(client.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: state.networkPassphrase,
  })
    .addOperation(new Contract(state.tokenContractId).call("balance", new Address(holder).toScVal()))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`token balance simulation failed for ${holder}`);
  }
  return BigInt(scValToNative(sim.result.retval));
}

const addr = (value: string): BuildArg => ({ type: "address", value });
const u32 = (value: number): BuildArg => ({ type: "u32", value });

describe("Soroban quickstart E2E: deliver → partial approve → approve → dispute → resolve", () => {
  const [first, second] = MILESTONE_AMOUNTS.map(BigInt);
  const partial = first / 2n;

  it("starts from a funded escrow holding every milestone amount", async () => {
    expect(await tokenBalance(state.contractId)).toBe(first + second);
  });

  it("freelancer marks milestone 0 delivered", async () => {
    const hash = await callThroughBackend(state.contractId, "mark_delivered", freelancer, [
      addr(state.freelancer),
      u32(0),
    ]);
    await expectIndexedEvent(state.contractId, "deliver", hash);
    await expectMilestoneStatus(state.contractId, 0, "Delivered");
  });

  it("client partially approves milestone 0 through /partial-release", async () => {
    const built = await api("POST", `/api/jobs/${state.contractId}/milestones/0/partial-release`, {
      amount: partial.toString(),
      sourceAddress: state.client,
    });
    expect(built.status).toBe(200);
    expect(built.body).toMatchObject({ success: true, data: { xdr: expect.any(String) } });

    const hash = await signAndSubmit(built.body.data.xdr, client);
    await expectIndexedEvent(state.contractId, "approve", hash);
    await expectMilestoneStatus(state.contractId, 0, "PartiallyReleased");
    expect(await tokenBalance(state.contractId)).toBe(first + second - partial);
  });

  it("client approves the rest of milestone 0", async () => {
    const hash = await callThroughBackend(state.contractId, "approve_milestone", client, [
      addr(state.client),
      u32(0),
    ]);
    await expectIndexedEvent(state.contractId, "approve", hash);
    await expectMilestoneStatus(state.contractId, 0, "Released");
    expect(await tokenBalance(state.contractId)).toBe(second);
  });

  it("freelancer delivers milestone 1 and the client disputes it", async () => {
    const delivered = await callThroughBackend(state.contractId, "mark_delivered", freelancer, [
      addr(state.freelancer),
      u32(1),
    ]);
    await expectIndexedEvent(state.contractId, "deliver", delivered);

    const disputed = await callThroughBackend(state.contractId, "raise_dispute", client, [
      addr(state.client),
      u32(1),
      { type: "bytes", value: "11".repeat(32) }, // reason_hash
    ]);
    await expectIndexedEvent(state.contractId, "dispute", disputed);
    await expectMilestoneStatus(state.contractId, 1, "Disputed");
  });

  it("arbiter resolves the dispute for the freelancer and the escrow is emptied", async () => {
    const hash = await callThroughBackend(state.contractId, "resolve_dispute", arbiter, [
      addr(state.arbiter),
      u32(1),
      { type: "bool", value: true },
      { type: "bytes", value: "22".repeat(32) }, // decision_hash
    ]);
    await expectIndexedEvent(state.contractId, "resolve", hash);
    await expectMilestoneStatus(state.contractId, 1, "Released");
    expect(await tokenBalance(state.contractId)).toBe(0n);
  });
});

describe("Soroban quickstart E2E: claim auto-release after the window elapses", () => {
  const AUTO_RELEASE_SECONDS = 5;
  const AMOUNT = "1000";
  let escrowId: string;

  it("creates a short-window escrow through the factory and both parties accept", async () => {
    const built = await api("POST", "/api/jobs/build-tx", {
      contractId: state.factoryContractId,
      method: "create_escrow",
      sourceAddress: client.publicKey(),
      args: [
        addr(state.client),
        addr(state.freelancer),
        addr(state.arbiter),
        addr(state.tokenContractId),
        { type: "u64", value: String(AUTO_RELEASE_SECONDS) },
        { type: "vec", value: [{ type: "i128", value: AMOUNT }] },
        { type: "vec", value: [{ type: "bytes", value: "00".repeat(32) }] },
        {
          type: "struct",
          value: {
            funding_mode: { type: "enum", value: "Upfront" },
            dispute_timeout_seconds: { type: "u64", value: String(30 * 86_400) },
            arbiter_fee_bps: { type: "u32", value: 0 },
          },
        },
        { type: "bytes", value: randomBytes(32).toString("hex") },
      ],
    });
    expect(built.status).toBe(200);

    const tx = TransactionBuilder.fromXDR(built.body.data.xdr, state.networkPassphrase) as Transaction;
    tx.sign(client);
    const submitted = await api("POST", "/api/jobs/submit", {
      signedXdr: tx.toXDR(),
      sourceAddress: client.publicKey(),
    });
    expect(submitted.status).toBe(200);
    const result = await server.pollTransaction(submitted.body.data.hash, { attempts: 60 });
    if (result.status !== Api.GetTransactionStatus.SUCCESS || !result.returnValue) {
      throw new Error("create_escrow returned no escrow address");
    }
    escrowId = Address.fromScVal(result.returnValue).toString();

    // accept_job / accept_arbiter are not build-tx methods; call them directly.
    const config = loadConfig();
    await invokeContract(server, config, freelancer, escrowId, "accept_job", [
      new Address(state.freelancer).toScVal(),
    ]);
    await invokeContract(server, config, arbiter, escrowId, "accept_arbiter", [
      new Address(state.arbiter).toScVal(),
    ]);

    await waitFor(
      "indexer to register the short-window escrow",
      async () => {
        const { body } = await api("GET", `/api/jobs/by-wallet/${state.client}`);
        return body?.data?.jobs?.find((j: { contract_id: string }) => j.contract_id === escrowId);
      },
      90_000,
      2_000,
    );
  });

  it("client funds and freelancer delivers", async () => {
    const funded = await callThroughBackend(escrowId, "fund", client, [addr(state.client)]);
    await expectIndexedEvent(escrowId, "fund", funded);
    expect(await tokenBalance(escrowId)).toBe(BigInt(AMOUNT));

    const delivered = await callThroughBackend(escrowId, "mark_delivered", freelancer, [
      addr(state.freelancer),
      u32(0),
    ]);
    await expectIndexedEvent(escrowId, "deliver", delivered);
  });

  it("freelancer claims the auto-release once the window has passed", async () => {
    await sleep((AUTO_RELEASE_SECONDS + 5) * 1_000);

    const built = await api("POST", `/api/jobs/${escrowId}/milestones/0/claim-auto-release`, {
      sourceAddress: state.freelancer,
    });
    expect(built.status).toBe(200);
    expect(built.body).toMatchObject({ success: true, data: { xdr: expect.any(String) } });

    const hash = await signAndSubmit(built.body.data.xdr, freelancer);
    await expectIndexedEvent(escrowId, "claim", hash);
    await expectMilestoneStatus(escrowId, 0, "Released");
    expect(await tokenBalance(escrowId)).toBe(0n);
  });
});
