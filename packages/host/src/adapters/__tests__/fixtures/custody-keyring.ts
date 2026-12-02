/**
 * A custody keyring built the way boot builds one: through parseCustodyKeyring,
 * the only CustodyKeyring builder, over one random 32-byte key under `kid`.
 */

import { parseCustodyKeyring } from "../../../domain/custody-keyring.js";
import type { CustodyKeyring } from "../../../domain/run-authority-contract.js";

/** One fresh custody key as DELEGATED_CUSTODY_KEYS spells it: base64 of 32 random bytes. */
export const freshCustodyKey = (): string => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");

export const custodyKeyringOf = (kid = "k1"): CustodyKeyring => {
  const parsed = parseCustodyKeyring({ active: kid, keys: { [kid]: freshCustodyKey() } });
  if (!parsed.ok) throw new Error(`fixture: ${parsed.error}`);
  return parsed.value;
};
