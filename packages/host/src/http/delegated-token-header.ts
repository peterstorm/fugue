/**
 * The inbound delegated-token contract (AD-7, FR-036): a run-starting caller
 * presents the Entra user token beside the realm `Authorization` as
 *
 *   X-Fugue-Delegated-Authorization: Bearer <compact JWT>
 *
 * parseDelegatedTokenHeader reads that header's value into a DelegatedHeader:
 * absent, present (the token, held only as a RedactedSecret from here on) or
 * malformed. The shape check is structural only; the token's signature and
 * claims are verified at admission, and only for a run that needs delegation.
 */

import type { DelegatedHeader } from "../domain/run-authority-contract.js";
import { redactSecret } from "../domain/redacted-secret.js";
import { isJwtShape } from "./auth-resolution.js";

/** The header's name, declared once in the domain (run-authority-refusal.ts), beside the parser of its value. */
export { DELEGATED_AUTHORIZATION_HEADER } from "../domain/run-authority-refusal.js";

/** `Bearer` and one space; the scheme is case-insensitive (RFC 7235 §2.1). */
const BEARER_PREFIX = /^bearer /i;

/** The header's value as the request carries it; `undefined` when the header is not sent. */
export const parseDelegatedTokenHeader = (value: string | undefined): DelegatedHeader => {
  if (value === undefined) return { kind: "absent" };
  const scheme = BEARER_PREFIX.exec(value);
  if (scheme === null) return { kind: "malformed" };
  const token = value.slice(scheme[0].length);
  return isJwtShape(token) ? { kind: "present", token: redactSecret(token) } : { kind: "malformed" };
};
