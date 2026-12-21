/** The delegated scope (DELEGATED_SCOPE, D4): the one OAuth scope a delegated user token must carry (`scp`). */

import { err, ok, type Result } from "@fuguejs/framework";
import type { DelegatedScope } from "./run-authority-contract.js";

/** One OAuth scope token (RFC 6749 §3.3 scope-token: no space, no quote, no backslash). */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

export type DelegatedScopeRefusal = { readonly kind: "delegated-scope-invalid"; readonly raw: string };

/** A scope is no secret, so the refusal carries it. */
export const parseDelegatedScope = (raw: string): Result<DelegatedScope, DelegatedScopeRefusal> =>
  SCOPE_TOKEN.test(raw) ? ok(raw as DelegatedScope) : err({ kind: "delegated-scope-invalid", raw });
