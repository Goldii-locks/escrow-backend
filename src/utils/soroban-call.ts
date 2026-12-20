/**
 * Soroban RPC call helpers (#620).
 *
 * Collapses the `new Contract → getAccount → new TransactionBuilder` sequence
 * that every contract read/write route used to repeat into two entry points:
 *
 * - `simulateRead`  – read-only simulation, returns the decoded retval.
 * - `prepareInvoke` – builds and prepares an invocation, returns unsigned XDR.
 *
 * `simulateCall` exposes the raw simulation response for callers that need
 * to inspect error strings or decode the retval themselves.
 *
 * It is also the one home of the RPC Server and simulation error mapping;
 * routes/jobs/shared.ts and errors.ts re-export them.
 */

import {
  Account,
  Contract,
  TransactionBuilder,
  BASE_FEE,
  scValToNative,
} from "@stellar/stellar-sdk";
import type { xdr } from "@stellar/stellar-sdk";
import { Server } from "@stellar/stellar-sdk/rpc";
import { config } from "../config.js";
import { rpcAllowHttp } from "./rpc-allow-http.js";
import { getInclusionFee } from "./fee-helper.js";
import { formatError } from "./format-error.js";

// The Server below is bound to one URL for the process lifetime, so keep the
// URL it was built with; getRpcUrl() reports exactly that one.
const RPC_URL = config.sorobanRpcUrl;

// #691: Apply an explicit HTTP timeout so stalled RPC connections surface as
// a 504 rather than hanging indefinitely. Default 10 s; override via env.
const RPC_TIMEOUT_MS = config.rpcTimeoutMs;
export const server = new Server(RPC_URL, {
  timeout: RPC_TIMEOUT_MS,
  allowHttp: rpcAllowHttp(RPC_URL),
});

/** RPC URL the module-level Server was built with (#602). */
export function getRpcUrl(): string {
  return RPC_URL;
}

/**
 * Source account for read-only simulations (#616). Simulation never checks
 * the source sequence number, so a local Account needs no RPC getAccount
 * lookup — and removes the hidden DEPLOYER_ADDRESS requirement that turned
 * every read endpoint into a 500 when it was unset.
 */
export function simulationSource(): Account {
  return new Account(config.simulationSource, "0");
}

/** Transaction timeout (seconds) applied to every built transaction. */
const TX_TIMEOUT_S = 30;

type SimulateResponse = Awaited<ReturnType<Server["simulateTransaction"]>>;

/**
 * Map a Soroban simulation error string to an HTTP status + client-safe
 * message:
 *  - Contract error code → mapped status, or 422 when the code is unknown
 *  - Upstream RPC timeout → 504
 *  - Missing source account → 404 (Account not found)
 *  - Missing / unregistered contract → 404 (Contract not found)
 *  - Contract assertion / revert without a code → 422
 *  - Everything else → 500
 */
import { getContractError, type ContractType } from "./contract-errors.js";

export type SimErrorClassification = {
  status: number;
  message: string;
  code?: number;
  name?: string;
};

export function classifySimError(
  rawError: string,
  contractType?: ContractType,
): SimErrorClassification {
  // 422 (or mapped status) – the contract ran and rejected the call. Checked
  // first (#1073): host diagnostics around an error code often contain wording
  // such as "not found" that the text patterns below would misclassify.
  const contractErrMatch =
    rawError.match(/Error\(Contract,\s*#?(\d+)\)/i) ||
    rawError.match(/contract error #?(\d+)/i);
  if (contractErrMatch) {
    const code = Number(contractErrMatch[1]);
    const errorDef = getContractError(code, contractType);
    if (errorDef) {
      return {
        status: errorDef.status,
        message: errorDef.message,
        code,
        name: errorDef.name,
      };
    }
    return {
      status: 422,
      message: `Contract execution reverted (error code ${code})`,
      code,
    };
  }

  // 504 – upstream RPC stalled or timed out (#691)
  if (/timeout|ETIMEDOUT|ECONNRESET|socket hang up|request timeout|connect timeout/i.test(rawError)) {
    return { status: 504, message: "Upstream RPC timeout" };
  }

  // 404 – source account missing on the network
  if (/missing account|account not found/i.test(rawError)) {
    return { status: 404, message: "Source account not found on network" };
  }

  // 404 – contract missing / unregistered on the network. Contract error codes
  // were handled above, so they can never become a 404 here.
  if (
    /Error\(Storage,\s*MissingValue\)/i.test(rawError) ||
    /\bcontract not found\b/i.test(rawError) ||
    /\bContractNotFound\b/i.test(rawError) ||
    /\bno such contract\b/i.test(rawError) ||
    /\bnot found\b|\bNotFound\b/i.test(rawError)
  ) {
    return { status: 404, message: "Contract not found on network" };
  }

  // 422 – contract trapped without reporting an error code
  if (/revert|assert|panic|trap/i.test(rawError)) {
    return { status: 422, message: "Contract execution reverted" };
  }

  // 500 – everything else (never forward the raw error to the client)
  return { status: 500, message: "Internal server error" };
}

/**
 * Carries an HTTP status + client-safe message out of an async cache/dedup
 * block so the outer catch can respond correctly without re-classifying.
 * `rawError` keeps the original simulation error for server-side logging.
 */
export class SimError extends Error {
  status: number;
  code?: number;
  contractName?: string;
  rawError?: string;
  constructor(
    status: number,
    message: string,
    rawError?: string,
    code?: number,
    contractName?: string,
  ) {
    super(message);
    this.name = "SimError";
    this.status = status;
    this.rawError = rawError;
    this.code = code;
    this.contractName = contractName;
  }
}

/**
 * Raised by `prepareInvoke` when fetching the source account or preparing
 * the transaction fails. The original RPC error message is preserved so
 * callers can keep classifying on it.
 */
export class InvokeError extends Error {
  stage: "account" | "prepare";
  cause: unknown;
  constructor(stage: "account" | "prepare", cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "InvokeError";
    this.stage = stage;
    this.cause = cause;
  }
}

function buildTx(
  contractId: string,
  account: Account,
  method: string,
  args: xdr.ScVal[],
) {
  const contract = new Contract(contractId);
  return new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(TX_TIMEOUT_S)
    .build();
}

/**
 * Helper to build transactions for read-only simulations (#883).
 * Always uses BASE_FEE and simulationSource() without querying fee stats.
 */
export function buildSimulationTx(
  contractId: string,
  method: string,
  ...args: xdr.ScVal[]
) {
  return buildTx(contractId, simulationSource(), method, args);
}

/**
 * Simulate a contract call from simulationSource() and return the raw
 * simulation response. RPC failures (simulateTransaction throwing)
 * propagate unchanged.
 */
export async function simulateCall(
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<SimulateResponse> {
  return server.simulateTransaction(
    buildTx(contractId, simulationSource(), method, args),
  );
}

/**
 * Simulate a read-only contract call and return `scValToNative(retval)`.
 *
 * Throws `SimError` when the simulation reports an error (classified via
 * `classifySimError`) or returns no retval (500). RPC throws propagate
 * unchanged.
 */
export async function simulateRead(
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
  contractType?: ContractType,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const result = await simulateCall(contractId, method, args);

  if ("error" in result) {
    const rawError = String(result.error);
    const { status, message, code, name } = classifySimError(rawError, contractType);
    throw new SimError(status, message, rawError, code, name);
  }
  if ("result" in result && result.result?.retval) {
    return scValToNative(result.result.retval);
  }
  throw new SimError(500, "Internal server error");
}

/**
 * Build and prepare a contract invocation, returning the unsigned
 * transaction XDR. `source` is either a Stellar address (its account is
 * fetched) or an already-loaded account.
 *
 * Throws `InvokeError` (stage `account` or `prepare`) on RPC failure.
 */
export async function prepareInvoke(
  contractId: string,
  source: string | Account,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<string> {
  let account: Account;
  if (typeof source === "string") {
    try {
      account = await server.getAccount(source);
    } catch (err) {
      throw new InvokeError("account", err);
    }
  } else {
    account = source;
  }

  const tx = buildTx(contractId, account, method, args);
  try {
    const prepared = await server.prepareTransaction(tx);
    return prepared.toXDR();
  } catch (err) {
    throw new InvokeError("prepare", err);
  }
}

/** The fee breakdown + signing-validity payload returned to the frontend. */
export interface PreparedUnsignedTx {
  xdr: string;
  hash: string;
  validUntil: number;
  fee: { total: string; inclusion: string; resource: string };
}

export interface PrepareUnsignedPayloadParams {
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  sourceAddress: string;
  /**
   * Optional per-stage hook for route-specific trace logging (#1127),
   * called at each point one of the four previously-duplicated routes used
   * to log. `meta` carries the stage-specific detail those routes logged
   * alongside it (fee/timeout on "build").
   */
  onStage?: (
    stage: "account" | "account-fetched" | "fee" | "build" | "prepare",
    meta?: { fee?: string; timeout?: number },
  ) => void;
}

function toSimError(err: unknown): SimError {
  const rawError = formatError(err);
  const { status, message, code, name } = classifySimError(rawError);
  const simError = new SimError(status, message, rawError, code, name);
  // Keep the original failure's stack so server-side logs point at the RPC
  // call that failed, not at this wrapper.
  if (err instanceof Error && err.stack) simError.stack = err.stack;
  return simError;
}

/** Reads `maxTime` off a built transaction, falling back to now + timeout. */
function unsignedTxValidUntilOf(tx: { timeBounds?: { maxTime: string } }): number {
  const maxTime = Number(tx.timeBounds?.maxTime);
  if (Number.isFinite(maxTime) && maxTime > 0) return maxTime;
  return Math.floor(Date.now() / 1000) + config.unsignedTxTimeoutS;
}

/**
 * Build-tx's full sequence (#1127): fetch the account, price the inclusion
 * fee, build the transaction with the configured unsigned-tx timeout, call
 * prepareTransaction, and compute the total/resource fee split, hash and
 * signing-validity window. Previously duplicated, with drifting error
 * handling and logging, across build-tx, partial-release, claim-auto-release
 * and whitelist.
 *
 * Both RPC stages are wrapped so a failure comes out as a `SimError`, the
 * same way a failed simulation already does in `simulateRead` — callers
 * catch `err instanceof SimError` exactly as the rest of the routes do,
 * instead of duck-typing a plain `{ status, message }` object (#1128).
 */
export async function prepareUnsignedPayload(
  params: PrepareUnsignedPayloadParams,
): Promise<PreparedUnsignedTx> {
  const { contractId, method, args, sourceAddress, onStage } = params;

  onStage?.("account");
  let account: Account;
  try {
    account = await server.getAccount(sourceAddress);
  } catch (err) {
    throw toSimError(err);
  }
  onStage?.("account-fetched");

  onStage?.("fee");
  const inclusionFee = await getInclusionFee(server);

  onStage?.("build", { fee: inclusionFee, timeout: config.unsignedTxTimeoutS });
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: inclusionFee,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(config.unsignedTxTimeoutS)
    .build();

  onStage?.("prepare");
  let prepared;
  try {
    prepared = await server.prepareTransaction(tx);
  } catch (err) {
    throw toSimError(err);
  }

  const xdrOut = prepared.toXDR();
  const totalFee = String(prepared.fee);
  const resourceFee = String(
    BigInt(totalFee) >= BigInt(inclusionFee) ? BigInt(totalFee) - BigInt(inclusionFee) : 0n,
  );
  return {
    xdr: xdrOut,
    hash: Buffer.from(prepared.hash()).toString("hex"),
    validUntil: unsignedTxValidUntilOf(tx),
    fee: { total: totalFee, inclusion: String(inclusionFee), resource: resourceFee },
  };
}
