import {
  EVENT_TYPES,
  isKnownEventType,
  buildGetEventsRequest,
} from "../src/indexer/event_type_filter.js";

// ---------------------------------------------------------------------------
// EVENT_TYPES – contract-derived topics (#687, #1150)
// ---------------------------------------------------------------------------

// Pinned list of symbol_short! topics emitted by the milestone-escrow contract.
// Update this list when the contract adds/removes event topics.
const CONTRACT_TOPICS = [
  "acceptarb",
  "acceptjob",
  "adcovls",
  "adcovrf",
  "admin",
  "admincxl",
  "adminexc",
  "adminprp",
  "admovrf",
  "admovrls",
  "admstrm",
  "adtwsplt",
  "adtxrfd",
  "adtxrls",
  "approve",
  "arbchg",
  "arbsplit",
  "cancel",
  "cancelrev",
  "claim",
  "cxlappr",
  "cxlspref",
  "deliver",
  "dispescal",
  "dispute",
  "duedates",
  "emoverrid",
  "empause",
  "emunpause",
  "emunpausp",
  "epalloc",
  "epclaim",
  "epspltref",
  "evidence",
  "extend",
  "freerot",
  "fund",
  "init",
  "intyield",
  "iyspltref",
  "m_ext",
  "m_extcns",
  "migrate",
  "ms_add",
  "ms_incr",
  "ms_reduce",
  "msadmref",
  "msadmrel",
  "msfund",
  "msigappr",
  "msigcfg",
  "msigcfgp",
  "msigcfgx",
  "msiginit",
  "mslock",
  "msrev",
  "overdue",
  "p_strcns",
  "p_stream",
  "pause",
  "pf_charge",
  "pf_lock",
  "pf_ovr",
  "pf_set",
  "pf_split",
  "rep",
  "resolve",
  "resume",
  "rolechg",
  "splitref",
  "sprefnet",
  "sweep",
  "taxpaid",
  "taxrcpt",
  "taxwh",
  "taxwith",
  "treasury",
  "twspltref",
  "unaccref",
  "upgrade",
  "withdraw",
  "wldel",
  "wtok",
  "yldacc",
  "yldcons",
  "yldlock",
  "yldrate",
  "yldset",
  "yldunlock",
] as const;

describe("EVENT_TYPES", () => {
  it("matches the contract's emitted topics (drift guard, #1150)", () => {
    expect([...EVENT_TYPES].sort()).toEqual([...CONTRACT_TOPICS].sort());
  });

  it("contains exactly the contract's emitted topics", () => {
    expect(EVENT_TYPES.length).toBe(CONTRACT_TOPICS.length);
  });

  it("contains the core lifecycle discriminators", () => {
    for (const topic of [
      "init",
      "fund",
      "deliver",
      "approve",
      "dispute",
      "resolve",
      "claim",
      "cancel",
      "arbsplit",
      "wtok",
      "wldel",
    ]) {
      expect(EVENT_TYPES).toContain(topic);
    }
  });

  it("accepts the seven previously-missing contract topics (#1150)", () => {
    const missing = [
      "overdue",
      "ms_incr",
      "pf_charge",
      "duedates",
      "emunpausp",
      "rep",
      "treasury",
    ];
    for (const topic of missing) {
      expect(isKnownEventType(topic)).toBe(true);
      expect(EVENT_TYPES).toContain(topic);
    }
  });

  it("has no topic longer than symbol_short!'s 9-character limit", () => {
    for (const topic of EVENT_TYPES) {
      expect(typeof topic).toBe("string");
      expect(topic.length).toBeGreaterThan(0);
      expect(topic.length).toBeLessThanOrEqual(9);
    }
  });

  it("has no duplicated topics", () => {
    expect(new Set([...EVENT_TYPES]).size).toBe(EVENT_TYPES.length);
  });

  it("isKnownEventType accepts known topics and rejects unknown ones", () => {
    expect(isKnownEventType("fund")).toBe(true);
    expect(isKnownEventType("arbsplit")).toBe(true);
    expect(isKnownEventType("initialized")).toBe(false);
    expect(isKnownEventType("token_whitelisted")).toBe(false);
    expect(isKnownEventType("")).toBe(false);
    expect(isKnownEventType(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// buildGetEventsRequest – wildcard request building (#688)
// ---------------------------------------------------------------------------

describe("buildGetEventsRequest", () => {
  it("filters by contract only, with no topic filter", () => {
    const request = buildGetEventsRequest({
      startLedger: 42,
      contractIds: ["CONTRACT-ALPHA"],
      limit: 100,
    });

    expect(request.filters).toHaveLength(1);
    expect(request.filters[0].type).toBe("contract");
    expect(request.filters[0].contractIds).toEqual(["CONTRACT-ALPHA"]);
    // A positional ["*"] would match one-topic events only, dropping every
    // event that carries party addresses as extra topics (#739).
    expect(request.filters[0].topics).toBeUndefined();
  });

  it("passes startLedger and limit through, defaulting limit to 100", () => {
    expect(
      buildGetEventsRequest({ startLedger: 999, contractIds: ["C1", "C2"], limit: 50 })
        .limit
    ).toBe(50);
    const withDefault = buildGetEventsRequest({ startLedger: 1, contractIds: ["C"] });
    expect(withDefault.limit).toBe(100);
    expect(withDefault.startLedger).toBe(1);
  });

  it("supports cursor paging without a startLedger", () => {
    const request = buildGetEventsRequest({ cursor: "cursor-1", limit: 100 });
    expect(request.cursor).toBe("cursor-1");
    expect(request.startLedger).toBeUndefined();
  });
});
