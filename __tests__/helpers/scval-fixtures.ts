import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";

/** Deterministic, valid G-address for fixture slot `n`. */
export const testAddress = (n: number): string =>
  Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey();

export const CLIENT = testAddress(1);
export const FREELANCER = testAddress(2);
export const ARBITER = testAddress(3);
export const TOKEN = testAddress(4);

/** Build a real get_job retval ScVal (an scvMap, as the contract returns). */
export function jobScVal(
  milestones: Array<{ amount: bigint; status: string }> = [{ amount: 100n, status: "Pending" }],
  funded = true,
  extra?: {
    funding_mode?: "Upfront" | "PerMilestone";
    funded_at?: bigint;
    accepted_count?: number;
    /** get_escrow_state nests these under `paused` and `cancel`. */
    escrow_flags?: { paused_admin?: boolean; paused_emergency?: boolean; cancel_locked?: boolean };
    milestones_extra?: Array<{ due_at?: bigint; funded?: boolean; released_amount?: bigint; delivered_at?: bigint }>;
  },
): xdr.ScVal {
  const entries: xdr.ScMapEntry[] = [
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("client"), val: new Address(CLIENT).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("freelancer"), val: new Address(FREELANCER).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("arbiter"), val: new Address(ARBITER).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("token"), val: new Address(TOKEN).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("funded"), val: xdr.ScVal.scvBool(funded) }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("milestones"),
      val: xdr.ScVal.scvVec(
        milestones.map((m, i) => {
          const me = extra?.milestones_extra?.[i];
          const mEntries: xdr.ScMapEntry[] = [
            new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: nativeToScVal(m.amount, { type: "i128" }) }),
            new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("status"), val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(m.status)]) }),
          ];
          if (me?.released_amount !== undefined) mEntries.push(new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("released_amount"), val: nativeToScVal(me.released_amount, { type: "i128" }) }));
          if (me?.delivered_at !== undefined) mEntries.push(new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("delivered_at"), val: nativeToScVal(me.delivered_at, { type: "u64" }) }));
          if (me?.due_at !== undefined) mEntries.push(new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("due_at"), val: nativeToScVal(me.due_at, { type: "u64" }) }));
          if (me?.funded !== undefined) mEntries.push(new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("funded"), val: xdr.ScVal.scvBool(me.funded) }));
          return xdr.ScVal.scvMap(mEntries);
        }),
      ),
    }),
  ];
  if (extra?.funding_mode) {
    entries.push(new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("funding_mode"), val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(extra.funding_mode)]) }));
  }
  if (extra?.funded_at !== undefined) {
    entries.push(new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("funded_at"), val: nativeToScVal(extra.funded_at, { type: "u64" }) }));
  }
  if (extra?.accepted_count !== undefined) {
    entries.push(new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("accepted_count"), val: xdr.ScVal.scvU32(extra.accepted_count) }));
  }
  if (extra?.escrow_flags) {
    const f = extra.escrow_flags;
    entries.push(new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("paused"), val: nativeToScVal({ admin: f.paused_admin ?? false, emergency: f.paused_emergency ?? false }) }));
    entries.push(new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("cancel"), val: nativeToScVal({ locked: f.cancel_locked ?? false, approval_mask: 0 }) }));
  }
  return xdr.ScVal.scvMap(entries);
}

/** Build a real get_whitelisted_tokens retval: an scvVec of Address ScVals. */
export const tokenVecScVal = (...addresses: string[]): xdr.ScVal =>
  xdr.ScVal.scvVec(addresses.map((a) => new Address(a).toScVal()));
