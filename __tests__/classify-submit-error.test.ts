import { classifySubmitError } from "../src/routes/jobs/errors.js";

// Hex strings whose digits used to trip the bare 401 / 404 patterns (#1072).
const HASH_401 = "9a401f3be7c24d0186aa5540171c9e02b7d3f6a8401bc95e6d7f80112233aabb";
const HASH_404 = "7c404b1de5f3a2908877665544332211ffeeddccbbaa99887766554044040404";

const UNAUTHORIZED = "Unauthorized: invalid signature or wrong network";
const NOT_FOUND = "Account or contract not found on network";
const REJECTED = "Transaction rejected by network";
const MALFORMED = "Malformed transaction XDR";
const INTERNAL = "Internal server error";

describe("classifySubmitError (#1072)", () => {
  it.each<[string, number, string]>([
    // 504
    [`request timeout submitting ${HASH_401}`, 504, "Upstream RPC timeout"],
    [`ETIMEDOUT while sending ${HASH_404}`, 504, "Upstream RPC timeout"],

    // 401
    ["tx_bad_auth", 401, UNAUTHORIZED],
    [`tx ${HASH_404} failed: tx_bad_auth`, 401, UNAUTHORIZED],
    ['{"result":{"_switch":{"name":"txBadAuth","value":-6}}}', 401, UNAUTHORIZED],
    ["tx_failed: op_bad_auth", 401, UNAUTHORIZED],
    ["HTTP 401", 401, UNAUTHORIZED],
    ["HTTP/1.1 401", 401, UNAUTHORIZED],
    ["Request failed with status code 401", 401, UNAUTHORIZED],
    ['{"status":401}', 401, UNAUTHORIZED],
    [`Unauthorized request for ${HASH_404}`, 401, UNAUTHORIZED],

    // 404
    ["tx_no_source_account", 404, NOT_FOUND],
    [`tx ${HASH_401} failed: tx_no_source_account`, 404, NOT_FOUND],
    ['{"result":{"_switch":{"name":"txNoAccount","value":-8}}}', 404, NOT_FOUND],
    ["HTTP 404", 404, NOT_FOUND],
    ["Request failed with status code 404", 404, NOT_FOUND],
    [`account not found for ${HASH_401}`, 404, NOT_FOUND],

    // 422
    [`tx ${HASH_401} failed: tx_bad_seq`, 422, REJECTED],
    [`tx ${HASH_404} failed: tx_bad_seq`, 422, REJECTED],
    [`tx_too_late for hash ${HASH_401}`, 422, REJECTED],
    [`tx_too_late for hash ${HASH_404}`, 422, REJECTED],
    [`{"hash":"${HASH_404}","result":{"name":"txBadSeq"}}`, 422, REJECTED],
    [`transaction ${HASH_401} failed`, 422, REJECTED],
    ["tx_failed at ledger 54014041", 422, REJECTED],
    [
      `contract error #7 in ${HASH_404}`,
      422,
      "Contract execution reverted (error code 7)",
    ],

    // 400
    [`tx_malformed ${HASH_401}`, 400, MALFORMED],
    [`invalid xdr AAAA404AAAA401 in ${HASH_404}`, 400, MALFORMED],

    // 500
    [`unexpected response for ${HASH_401}`, 500, INTERNAL],
    [`unexpected response for ${HASH_404}`, 500, INTERNAL],
    ["unexpected response at ledger 401", 500, INTERNAL],
    ["unexpected response at ledger 404", 500, INTERNAL],
  ])("maps %s to %i", (raw, status, message) => {
    expect(classifySubmitError(raw)).toEqual({ status, message });
  });
});
