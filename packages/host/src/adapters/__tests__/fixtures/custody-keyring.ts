/**
 * Custody keyrings built the way boot builds one: through parseCustodyKeyring,
 * the only CustodyKeyring builder, over base64 keys as DELEGATED_CUSTODY_KEYS
 * spells them.
 */

import { parseCustodyKeyring } from "../../../domain/custody-keyring.js";
import type { CustodyKeyring } from "../../../domain/run-authority-contract.js";

/** One fresh custody key as DELEGATED_CUSTODY_KEYS spells it: base64 of 32 random bytes. */
export const freshCustodyKey = (): string => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");

/** The keyring holding `keys` (kid to base64 key), sealing under `active`: for rotation rows that share keys across keyrings. */
export const custodyKeyringWith = (active: string, keys: Readonly<Record<string, string>>): CustodyKeyring => {
  const parsed = parseCustodyKeyring({ active, keys });
  if (!parsed.ok) throw new Error(`fixture: ${parsed.error}`);
  return parsed.value;
};

/** A keyring of one fresh key under `kid`. */
export const custodyKeyringOf = (kid = "k1"): CustodyKeyring => custodyKeyringWith(kid, { [kid]: freshCustodyKey() });
