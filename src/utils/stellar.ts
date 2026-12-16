// Namespace import: config.ts loads this module everywhere, including in test
// suites whose partial SDK mocks have no StrKey export. A named import would
// fail at link time there even though StrKey is never used.
import * as StellarSdk from "@stellar/stellar-sdk";

/** Returns true when `contractId` is a valid Soroban contract address (C...). */
export function isValidStellarContractId(contractId: string): boolean {
  return (
    typeof contractId === "string" &&
    StellarSdk.StrKey.isValidContract(contractId)
  );
}

/** Returns true when `address` is a valid Stellar account address (G...). */
export function isValidStellarAddress(address: string): boolean {
  return (
    typeof address === "string" &&
    StellarSdk.StrKey.isValidEd25519PublicKey(address)
  );
}
