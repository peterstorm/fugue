/**
 * The inbound delegated-token contract (AD-7, FR-036): a run-starting caller
 * presents the Entra user token beside the realm `Authorization` as
 *
 *   X-Fugue-Delegated-Authorization: Bearer <compact JWT>
 *
 * The token is held only as a RedactedSecret from here on. The shape check is
 * structural only; signature and claims are verified at admission, and only
 * for a run that needs delegation.
 */

import type { DelegatedHeader } from "../domain/run-authority-contract.js";
import { redactSecret } from "../domain/redacted-secret.js";
import { isJwtShape } from "./auth-resolution.js";

export { DELEGATED_AUTHORIZATION_HEADER } from "../domain/run-authority-refusal.js";

/** `Bearer` and one space; the scheme is case-insensitive (RFC 7235 §2.1). */
const BEARER_PREFIX = /^bearer /i;

export const parseDelegatedTokenHeader = (value: string | undefined): DelegatedHeader => {
  if (value === undefined) return { kind: "absent" };
  const scheme = BEARER_PREFIX.exec(value);
  if (scheme === null) return { kind: "malformed" };
  const token = value.slice(scheme[0].length);
  return isJwtShape(token) ? { kind: "present", token: redactSecret(token) } : { kind: "malformed" };
};
