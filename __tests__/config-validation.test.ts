import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { Networks } from "@stellar/stellar-sdk";
import { config, validateConfigAtStartup } from "../src/config.js";
import { submitRateLimit } from "../src/middleware/job-contract-rate-limit.js";

describe("numeric env validation (#624)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("uses defaults when variables are unset", () => {
    delete process.env.POLL_INTERVAL_MS;
    delete process.env.RATE_LIMIT_MAX;
    delete process.env.WHITELIST_CACHE_TTL_S;
    expect(config.pollIntervalMs).toBe(15000);
    expect(config.rateLimitMax).toBe(100);
    expect(config.whitelistCacheTtlS).toBe(60);
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("POLL_INTERVAL_MS=abc fails startup naming the variable", () => {
    process.env.POLL_INTERVAL_MS = "abc";
    expect(() => validateConfigAtStartup()).toThrow(/POLL_INTERVAL_MS/);
  });

  it("RECONCILE_INTERVAL_MS=abc fails startup naming the variable (#926)", () => {
    process.env.RECONCILE_INTERVAL_MS = "abc";
    expect(() => validateConfigAtStartup()).toThrow(/RECONCILE_INTERVAL_MS/);
  });

  it("truncated numbers like RATE_LIMIT_MAX=100r fail startup", () => {
    process.env.RATE_LIMIT_MAX = "100r";
    expect(() => config.rateLimitMax).toThrow(/RATE_LIMIT_MAX/);
    expect(() => validateConfigAtStartup()).toThrow(/RATE_LIMIT_MAX/);
  });

  it("accepts valid overrides live without re-importing", () => {
    process.env.POLL_INTERVAL_MS = "5000";
    expect(config.pollIntervalMs).toBe(5000);
  });

  it("empty-but-set values fall back to defaults", () => {
    process.env.POLL_INTERVAL_MS = "";
    expect(config.pollIntervalMs).toBe(15000);
  });

  it.each([
    ["whitespace-only", "  ", 100],
    ["surrounding whitespace", " 5 ", 5],
  ])("normalizes %s decimal input", (_label, value, expected) => {
    process.env.RATE_LIMIT_MAX = value;
    expect(config.rateLimitMax).toBe(expected);
  });

  it.each(["0x10", "1e3"])("rejects non-decimal integer input %s", (value) => {
    process.env.RATE_LIMIT_MAX = value;
    expect(() => config.rateLimitMax).toThrow(/RATE_LIMIT_MAX/);
  });

  it("skips a blank primary value before reading a legacy integer alias", () => {
    process.env.INDEXER_RUNNER_FAILURE_THRESHOLD = "  ";
    process.env.POLLER_FAILURE_THRESHOLD = "7";
    expect(config.indexerRunnerFailureThreshold).toBe(7);
  });

  it("SUBMIT_RATE_MAX=abc fails startup naming the variable (#873)", () => {
    void submitRateLimit; // module import registers the SUBMIT_RATE prefix
    process.env.SUBMIT_RATE_MAX = "abc";
    expect(() => validateConfigAtStartup()).toThrow(/SUBMIT_RATE_MAX/);
  });

  it("route limiter and webhook defaults are unchanged when unset (#873)", () => {
    delete process.env.SUBMIT_RATE_MAX;
    delete process.env.SUBMIT_RATE_WINDOW_MS;
    delete process.env.WEBHOOK_RATE_LIMIT_MAX;
    expect(config.webhookRateLimitMax).toBe(30);
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("WEBHOOK_RATE_LIMIT_MAX=20/min fails startup (#873)", () => {
    process.env.WEBHOOK_RATE_LIMIT_MAX = "20/min";
    expect(() => validateConfigAtStartup()).toThrow(/WEBHOOK_RATE_LIMIT_MAX/);
  });
});

describe("JSON_BODY_LIMIT validation (#1066)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("JSON_BODY_LIMIT=abc fails startup naming the variable", () => {
    process.env.JSON_BODY_LIMIT = "abc";
    expect(() => validateConfigAtStartup()).toThrow(/JSON_BODY_LIMIT/);
  });

  it("JSON_BODY_LIMIT=0 fails startup naming the variable", () => {
    process.env.JSON_BODY_LIMIT = "0";
    expect(() => validateConfigAtStartup()).toThrow(/JSON_BODY_LIMIT/);
  });

  it("JSON_BODY_LIMIT=64kb passes", () => {
    process.env.JSON_BODY_LIMIT = "64kb";
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("JSON_BODY_LIMIT=1mb passes", () => {
    process.env.JSON_BODY_LIMIT = "1mb";
    expect(() => validateConfigAtStartup()).not.toThrow();
  });
});

describe("RPC URL and network passphrase (#1076)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("defaults to testnet when unset", () => {
    delete process.env.SOROBAN_RPC_URL;
    delete process.env.SOROBAN_NETWORK_PASSPHRASE;
    expect(config.sorobanRpcUrl).toBe("https://soroban-testnet.stellar.org");
    expect(config.networkPassphrase).toBe(Networks.TESTNET);
  });

  it("reads overrides live", () => {
    process.env.SOROBAN_RPC_URL = "https://rpc.example.test";
    process.env.SOROBAN_NETWORK_PASSPHRASE = Networks.PUBLIC;
    expect(config.sorobanRpcUrl).toBe("https://rpc.example.test");
    expect(config.networkPassphrase).toBe(Networks.PUBLIC);
  });

  it("reads SOROBAN_NETWORK_PASSPHRASE from process.env in exactly one place", () => {
    const readers = (readdirSync("src", { recursive: true }) as string[])
      .filter((file) => file.endsWith(".ts"))
      .flatMap((file) => {
        const source = readFileSync(join("src", file), "utf8");
        const reads = source.match(/process\.env\.SOROBAN_NETWORK_PASSPHRASE/g) ?? [];
        return reads.map(() => file);
      });
    expect(readers).toEqual(["config.ts"]);
  });
});

describe("token metadata TTL validation (#1077)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("keeps the defaults when unset", () => {
    delete process.env.TOKEN_METADATA_CACHE_TTL_SECONDS;
    delete process.env.TOKEN_METADATA_FAILURE_TTL_SECONDS;
    expect(config.tokenMetadataCacheTtlS).toBe(86400);
    expect(config.tokenMetadataFailureTtlS).toBe(60);
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it.each(["1d", "59"])(
    "TOKEN_METADATA_CACHE_TTL_SECONDS=%s fails startup naming the variable",
    (value) => {
      process.env.TOKEN_METADATA_CACHE_TTL_SECONDS = value;
      expect(() => validateConfigAtStartup()).toThrow(/TOKEN_METADATA_CACHE_TTL_SECONDS/);
    },
  );

  it.each(["1m", "0"])(
    "TOKEN_METADATA_FAILURE_TTL_SECONDS=%s fails startup naming the variable",
    (value) => {
      process.env.TOKEN_METADATA_FAILURE_TTL_SECONDS = value;
      expect(() => validateConfigAtStartup()).toThrow(/TOKEN_METADATA_FAILURE_TTL_SECONDS/);
    },
  );
});

describe("SIMULATION_SOURCE validation (#1080)", () => {
  const OLD_ENV = { ...process.env };
  const DEFAULT_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it.each([
    ["garbage", "nonsense"],
    ["a contract ID", "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA"],
  ])("fails startup naming the variable for %s", (_label, value) => {
    process.env.SIMULATION_SOURCE = value;
    expect(() => validateConfigAtStartup()).toThrow(/SIMULATION_SOURCE/);
  });

  it("uses the built-in default when unset or empty", () => {
    delete process.env.SIMULATION_SOURCE;
    expect(() => validateConfigAtStartup()).not.toThrow();
    expect(config.simulationSource).toBe(DEFAULT_SOURCE);

    process.env.SIMULATION_SOURCE = "";
    expect(() => validateConfigAtStartup()).not.toThrow();
    expect(config.simulationSource).toBe(DEFAULT_SOURCE);
  });

  it("accepts a valid account address", () => {
    const source = "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX";
    process.env.SIMULATION_SOURCE = source;
    expect(() => validateConfigAtStartup()).not.toThrow();
    expect(config.simulationSource).toBe(source);
  });
});

describe("FACTORY_CONTRACT_ID validation (#1131)", () => {
  const OLD_ENV = { ...process.env };
  const VALID_FACTORY = "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("returns undefined, and does not throw, when unset or empty", () => {
    delete process.env.FACTORY_CONTRACT_ID;
    expect(() => validateConfigAtStartup()).not.toThrow();
    expect(config.factoryContractId).toBeUndefined();

    process.env.FACTORY_CONTRACT_ID = "";
    expect(() => validateConfigAtStartup()).not.toThrow();
    expect(config.factoryContractId).toBeUndefined();

    process.env.FACTORY_CONTRACT_ID = "   ";
    expect(() => validateConfigAtStartup()).not.toThrow();
    expect(config.factoryContractId).toBeUndefined();
  });

  it("accepts a valid contract ID, trimmed", () => {
    process.env.FACTORY_CONTRACT_ID = `  ${VALID_FACTORY}  `;
    expect(() => validateConfigAtStartup()).not.toThrow();
    expect(config.factoryContractId).toBe(VALID_FACTORY);
  });

  it.each([
    ["garbage", "nonsense"],
    ["a G-address", "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX"],
  ])("fails startup naming the variable for %s", (_label, value) => {
    process.env.FACTORY_CONTRACT_ID = value;
    expect(() => validateConfigAtStartup()).toThrow(/FACTORY_CONTRACT_ID/);
  });
});

describe("related numeric settings validation (#1069)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("defaults pass", () => {
    delete process.env.POLL_INTERVAL_MS;
    delete process.env.POLL_INTERVAL_MAX_MS;
    delete process.env.INDEXER_RPC_INITIAL_BACKOFF_MS;
    delete process.env.INDEXER_RPC_MAX_BACKOFF_MS;
    delete process.env.READY_MAX_POLL_AGE_MS;
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("POLL_INTERVAL_MS above POLL_INTERVAL_MAX_MS fails naming both", () => {
    process.env.POLL_INTERVAL_MS = "300000";
    process.env.POLL_INTERVAL_MAX_MS = "120000";
    expect(() => validateConfigAtStartup()).toThrow(/POLL_INTERVAL_MS.*POLL_INTERVAL_MAX_MS|POLL_INTERVAL_MAX_MS.*POLL_INTERVAL_MS/);
  });

  it("INDEXER_RPC_INITIAL_BACKOFF_MS above INDEXER_RPC_MAX_BACKOFF_MS fails naming both", () => {
    process.env.INDEXER_RPC_INITIAL_BACKOFF_MS = "60000";
    process.env.INDEXER_RPC_MAX_BACKOFF_MS = "1000";
    expect(() => validateConfigAtStartup()).toThrow(
      /INDEXER_RPC_INITIAL_BACKOFF_MS.*INDEXER_RPC_MAX_BACKOFF_MS|INDEXER_RPC_MAX_BACKOFF_MS.*INDEXER_RPC_INITIAL_BACKOFF_MS/,
    );
  });

  it("READY_MAX_POLL_AGE_MS not larger than POLL_INTERVAL_MS fails naming both", () => {
    process.env.POLL_INTERVAL_MS = "15000";
    process.env.READY_MAX_POLL_AGE_MS = "15000";
    expect(() => validateConfigAtStartup()).toThrow(
      /READY_MAX_POLL_AGE_MS.*POLL_INTERVAL_MS|POLL_INTERVAL_MS.*READY_MAX_POLL_AGE_MS/,
    );
  });
});

describe("unsigned XDR env validation (#1094)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("uses the documented defaults when unset (180s timeout, 20s min remaining)", () => {
    delete process.env.UNSIGNED_TX_TIMEOUT_S;
    delete process.env.UNSIGNED_TX_MIN_REMAINING_S;
    expect(config.unsignedTxTimeoutS).toBe(180);
    expect(config.unsignedTxMinRemainingS).toBe(20);
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("UNSIGNED_TX_TIMEOUT_S=3m fails startup naming the variable", () => {
    process.env.UNSIGNED_TX_TIMEOUT_S = "3m";
    expect(() => validateConfigAtStartup()).toThrow(/UNSIGNED_TX_TIMEOUT_S/);
  });

  it("UNSIGNED_TX_TIMEOUT_S=60 below the 120s floor fails naming the variable", () => {
    process.env.UNSIGNED_TX_TIMEOUT_S = "60";
    expect(() => validateConfigAtStartup()).toThrow(/UNSIGNED_TX_TIMEOUT_S/);
  });

  it("UNSIGNED_TX_TIMEOUT_S=400 above the 300s ceiling fails naming the variable", () => {
    process.env.UNSIGNED_TX_TIMEOUT_S = "400";
    expect(() => validateConfigAtStartup()).toThrow(/UNSIGNED_TX_TIMEOUT_S/);
  });

  it("accepts the explicit bounds 120s and 300s", () => {
    process.env.UNSIGNED_TX_TIMEOUT_S = "120";
    process.env.UNSIGNED_TX_MIN_REMAINING_S = "0";
    expect(config.unsignedTxTimeoutS).toBe(120);
    expect(config.unsignedTxMinRemainingS).toBe(0);
    expect(() => validateConfigAtStartup()).not.toThrow();

    process.env.UNSIGNED_TX_TIMEOUT_S = "300";
    process.env.UNSIGNED_TX_MIN_REMAINING_S = "299";
    expect(config.unsignedTxTimeoutS).toBe(300);
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("UNSIGNED_TX_MIN_REMAINING_S=abc fails startup naming the variable", () => {
    process.env.UNSIGNED_TX_MIN_REMAINING_S = "abc";
    expect(() => validateConfigAtStartup()).toThrow(/UNSIGNED_TX_MIN_REMAINING_S/);
  });

  it("UNSIGNED_TX_MIN_REMAINING_S=-1 fails startup naming the variable", () => {
    process.env.UNSIGNED_TX_MIN_REMAINING_S = "-1";
    expect(() => validateConfigAtStartup()).toThrow(/UNSIGNED_TX_MIN_REMAINING_S/);
  });

  it("MIN_REMAINING at or above TIMEOUT fails naming both variables", () => {
    process.env.UNSIGNED_TX_TIMEOUT_S = "120";
    process.env.UNSIGNED_TX_MIN_REMAINING_S = "120";
    expect(() => validateConfigAtStartup()).toThrow(
      /UNSIGNED_TX_MIN_REMAINING_S.*UNSIGNED_TX_TIMEOUT_S|UNSIGNED_TX_TIMEOUT_S.*UNSIGNED_TX_MIN_REMAINING_S/,
    );
  });
});

// ---------------------------------------------------------------------------
// Issue #1119: Inclusion fee settings validation at startup
// ---------------------------------------------------------------------------

describe("inclusion fee settings validation (#1119)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("defaults are unchanged when variables are unset", () => {
    delete process.env.INCLUSION_FEE_STRATEGY;
    delete process.env.INCLUSION_FEE_STROOPS;
    delete process.env.MAX_INCLUSION_FEE_STROOPS;
    delete process.env.INCLUSION_FEE_CACHE_TTL_S;
    expect(config.inclusionFeeStrategy).toBe("fixed");
    expect(config.inclusionFeeStroops).toBe(100);
    expect(config.maxInclusionFeeStroops).toBe(100_000);
    expect(config.feeStatsCacheTtlS).toBe(15);
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("INCLUSION_FEE_STRATEGY=feestats (wrong case) fails startup naming the variable", () => {
    process.env.INCLUSION_FEE_STRATEGY = "feestats";
    expect(() => validateConfigAtStartup()).toThrow(/INCLUSION_FEE_STRATEGY/);
  });

  it("INCLUSION_FEE_STRATEGY=fee-stats fails startup naming the variable", () => {
    process.env.INCLUSION_FEE_STRATEGY = "fee-stats";
    expect(() => validateConfigAtStartup()).toThrow(/INCLUSION_FEE_STRATEGY/);
  });

  it("INCLUSION_FEE_STRATEGY=feeStats passes", () => {
    process.env.INCLUSION_FEE_STRATEGY = "feeStats";
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("INCLUSION_FEE_STROOPS=abc fails startup naming the variable", () => {
    process.env.INCLUSION_FEE_STROOPS = "abc";
    expect(() => validateConfigAtStartup()).toThrow(/INCLUSION_FEE_STROOPS/);
  });

  it("INCLUSION_FEE_STROOPS=100.5 (not an integer) fails startup naming the variable", () => {
    process.env.INCLUSION_FEE_STROOPS = "100.5";
    expect(() => validateConfigAtStartup()).toThrow(/INCLUSION_FEE_STROOPS/);
  });

  it("INCLUSION_FEE_STROOPS=0 fails startup (must be >= 1)", () => {
    process.env.INCLUSION_FEE_STROOPS = "0";
    expect(() => validateConfigAtStartup()).toThrow(/INCLUSION_FEE_STROOPS/);
  });

  it("MAX_INCLUSION_FEE_STROOPS below INCLUSION_FEE_STROOPS fails startup naming both", () => {
    process.env.INCLUSION_FEE_STROOPS = "100";
    process.env.MAX_INCLUSION_FEE_STROOPS = "50";
    expect(() => validateConfigAtStartup()).toThrow(
      /MAX_INCLUSION_FEE_STROOPS.*INCLUSION_FEE_STROOPS|INCLUSION_FEE_STROOPS.*MAX_INCLUSION_FEE_STROOPS/,
    );
  });

  it("MAX_INCLUSION_FEE_STROOPS equal to INCLUSION_FEE_STROOPS passes", () => {
    process.env.INCLUSION_FEE_STROOPS = "100";
    process.env.MAX_INCLUSION_FEE_STROOPS = "100";
    expect(() => validateConfigAtStartup()).not.toThrow();
  });
});
