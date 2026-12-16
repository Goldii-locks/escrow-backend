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
  Networks,
  TransactionBuilder,
  BASE_FEE,
  scValToNative,
} from "@stellar/stellar-sdk";
import type { xdr } from "@stellar/stellar-sdk";
import { Server } from "@stellar/stellar-sdk/rpc";
import { config } from "../config.js";
import { rpcAllowHttp } from "./rpc-allow-http.js";

export const RPC_URL =
  process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
export const NETWORK_PASSPHRASE =
  process.env.SOROBAN_NETWORK_PASSPHRASE || Networks.TESTNET;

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
  return new Account(
    process.env.SIMULATION_SOURCE ||
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    "0",
  );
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
    networkPassphrase: NETWORK_PASSPHRASE,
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
