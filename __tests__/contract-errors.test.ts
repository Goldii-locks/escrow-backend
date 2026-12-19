import {
  ESCROW_ERRORS,
  FACTORY_ERRORS,
  getContractError,
} from "../src/utils/contract-errors.js";
import { classifySimError } from "../src/utils/soroban-call.js";

describe("contract-errors", () => {
  describe("ESCROW_ERRORS mappings", () => {
    it("maps InvalidStatus (code 7) to 409", () => {
      expect(ESCROW_ERRORS[7]).toEqual({
        name: "InvalidStatus",
        message: "Milestone or escrow status does not allow this operation",
        status: 409,
      });
    });

    it("maps DeadlineNotPassed (code 11) to 409", () => {
      expect(ESCROW_ERRORS[11]).toEqual({
        name: "DeadlineNotPassed",
        message: "The auto-release window has not passed yet",
        status: 409,
      });
    });

    it("maps NotFunded (code 4) to 400", () => {
      expect(ESCROW_ERRORS[4]).toEqual({
        name: "NotFunded",
        message: "Escrow is not yet funded",
        status: 400,
      });
    });

    it("maps Paused (code 13) to 409", () => {
      expect(ESCROW_ERRORS[13]).toEqual({
        name: "Paused",
        message: "Escrow is currently paused",
        status: 409,
      });
    });

    it("maps Unauthorized (code 5) to 403", () => {
      expect(ESCROW_ERRORS[5]).toEqual({
        name: "Unauthorized",
        message: "Caller is not authorized to perform this operation",
        status: 403,
      });
    });

    it("covers every escrow enum variant (1-57) (#1149)", () => {
      // Pinned enum names from milestone-escrow Error (1..57).
      const expected: Record<number, string> = {
        1: "AlreadyInitialized",
        2: "NotInitialized",
        3: "AlreadyFunded",
        4: "NotFunded",
        5: "Unauthorized",
        6: "InvalidMilestone",
        7: "InvalidStatus",
        8: "TokenNotWhitelisted",
        9: "TokenAlreadyWhitelisted",
        10: "InvalidAmount",
        11: "DeadlineNotPassed",
        12: "InvalidAddress",
        13: "Paused",
        14: "InvalidRatio",
        15: "InvalidExtension",
        16: "EscrowLocked",
        17: "MultiSigNoSigners",
        18: "MultiSigTooManySigners",
        19: "MultiSigInvalidThreshold",
        20: "MultiSigDuplicateSigner",
        21: "MultiSigInvalidSigner",
        22: "MultiSigThresholdNotMet",
        23: "MultiSigActionExpired",
        24: "MultiSigActionAlreadyExecuted",
        25: "MultiSigEmptyBalance",
        26: "TaxWithholdingInProgress",
        27: "PlatformFeeAllocationInProgress",
        28: "EmergencyPauseInProgress",
        29: "EmergencyPauseAlreadyActive",
        30: "NotPaused",
        31: "InvalidAllocationWeights",
        32: "EmptyBalance",
        33: "TimeExtInProgress",
        34: "PaymentStreamingInProgress",
        35: "FeeTooHigh",
        36: "ArithmeticOverflow",
        37: "InsufficientBalance",
        38: "InvalidDisputeTimeout",
        39: "DisputeTimeoutNotReached",
        40: "InvalidFundingMode",
        41: "MaxRevisions",
        42: "NothingToSweep",
        43: "NotAccepted",
        44: "InvalidParties",
        45: "TooManyMilestones",
        46: "EvidenceLimitReached",
        47: "InvalidDuration",
        48: "WhitelistFull",
        49: "WhitelistMinimum",
        50: "TooManyParties",
        51: "MigrationRequired",
        52: "AlreadyMigrated",
        53: "MultiSigConfigPending",
        54: "NoPendingMultiSigConfig",
        55: "DisputePending",
        56: "ReviewWindowClosed",
        57: "InvalidDeadline",
      };

      for (let code = 1; code <= 57; code++) {
        const err = getContractError(code, "escrow");
        expect(err).toBeDefined();
        expect(err?.name).toBe(expected[code]);
        expect(err?.status).toBeGreaterThanOrEqual(400);
        expect(err?.status).toBeLessThan(500);
      }

      expect(Object.keys(ESCROW_ERRORS).map(Number).sort((a, b) => a - b)).toEqual(
        Object.keys(expected).map(Number).sort((a, b) => a - b)
      );
    });
  });

  describe("FACTORY_ERRORS mappings", () => {
    it("maps TokenNotAllowed (code 1004) to 400", () => {
      expect(FACTORY_ERRORS[1004]).toEqual({
        name: "TokenNotAllowed",
        message: "Token is not allowed by factory policy",
        status: 400,
      });
    });

    it("maps Unauthorized (code 1003) to 403", () => {
      expect(FACTORY_ERRORS[1003]).toEqual({
        name: "Unauthorized",
        message: "Caller is not authorized to invoke factory operation",
        status: 403,
      });
    });

    it("covers every factory enum variant (1001-1013) (#1148)", () => {
      const expected: Record<number, string> = {
        1001: "NotInitialized",
        1002: "AlreadyInitialized",
        1003: "Unauthorized",
        1004: "TokenNotAllowed",
        1005: "AmountTooLow",
        1006: "InvalidDisputeTimeout",
        1007: "InvalidToken",
        1008: "EscrowNotFound",
        1009: "TooManyTokens",
        1010: "ArithmeticOverflow",
        1011: "NoPendingWasmHash",
        1012: "InvalidWasmHash",
        1013: "Paused",
      };

      for (const [codeStr, name] of Object.entries(expected)) {
        const code = Number(codeStr);
        const entry = FACTORY_ERRORS[code];
        expect(entry).toBeDefined();
        expect(entry.name).toBe(name);
        expect(entry.status).toBeGreaterThanOrEqual(400);
        expect(entry.status).toBeLessThan(500);
        expect(typeof entry.message).toBe("string");
        expect(entry.message.length).toBeGreaterThan(0);
      }

      // No stale/extra factory codes outside the enum range.
      expect(Object.keys(FACTORY_ERRORS).map(Number).sort((a, b) => a - b)).toEqual(
        Object.keys(expected).map(Number).sort((a, b) => a - b)
      );
    });
  });

  describe("getContractError helper", () => {
    it("returns escrow error definition when type is escrow", () => {
      const err = getContractError(7, "escrow");
      expect(err?.name).toBe("InvalidStatus");
      expect(err?.status).toBe(409);
    });

    it("returns factory error definition when type is factory", () => {
      const err = getContractError(1004, "factory");
      expect(err?.name).toBe("TokenNotAllowed");
      expect(err?.status).toBe(400);
    });

    it("returns undefined for unknown code", () => {
      expect(getContractError(999, "escrow")).toBeUndefined();
    });

    it("returns undefined when contractType is omitted", () => {
      expect(getContractError(7)).toBeUndefined();
    });
  });

  describe("classifySimError with contractType", () => {
    it("classifies escrow error #7 with friendly message and name", () => {
      const classified = classifySimError("HostError: Error(Contract, #7)", "escrow");
      expect(classified).toEqual({
        status: 409,
        message: "Milestone or escrow status does not allow this operation",
        code: 7,
        name: "InvalidStatus",
      });
    });

    it("classifies escrow error #11 (DeadlineNotPassed) with 409", () => {
      const classified = classifySimError("HostError: Error(Contract, #11)", "escrow");
      expect(classified).toEqual({
        status: 409,
        message: "The auto-release window has not passed yet",
        code: 11,
        name: "DeadlineNotPassed",
      });
    });

    it("classifies factory error #1004 (TokenNotAllowed) with 400", () => {
      const classified = classifySimError("HostError: Error(Contract, #1004)", "factory");
      expect(classified).toEqual({
        status: 400,
        message: "Token is not allowed by factory policy",
        code: 1004,
        name: "TokenNotAllowed",
      });
    });

    it("falls back to generic 422 when code is unknown to contract type", () => {
      const classified = classifySimError("HostError: Error(Contract, #99)", "escrow");
      expect(classified).toEqual({
        status: 422,
        message: "Contract execution reverted (error code 99)",
        code: 99,
      });
    });

    it("falls back to generic 422 when contract type is omitted", () => {
      const classified = classifySimError("HostError: Error(Contract, #7)");
      expect(classified).toEqual({
        status: 422,
        message: "Contract execution reverted (error code 7)",
        code: 7,
      });
    });
  });
});
