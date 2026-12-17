/**
 * The delegated scope (DELEGATED_SCOPE, D4): the grammar of the one OAuth scope
 * a delegated user token must carry (`scp`), and the only DelegatedScope
 * builder. Pure, a leaf beside the other identity-key parsers
 * (`entra-guid.ts`, `custody-keyring.ts`): `parseHostConfig` reads the env value and
 * hands it here, as it hands an Entra id to `entra-guid.ts`.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import type { DelegatedScope } from "./run-authority-contract.js";

/** One OAuth scope token (RFC 6749 §3.3 scope-token: no space, no quote, no backslash). */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/** Why a value is not one scope token: empty, or a character outside scope-token (whitespace, `"`, `\`, a control or non-ASCII). */
export type DelegatedScopeRefusal = { readonly kind: "delegated-scope-invalid"; readonly raw: string };

/** The only DelegatedScope builder: one OAuth scope token, unchanged. A scope is no secret, so the refusal carries it. */
export const parseDelegatedScope = (raw: string): Result<DelegatedScope, DelegatedScopeRefusal> =>
  SCOPE_TOKEN.test(raw) ? ok(raw as DelegatedScope) : err({ kind: "delegated-scope-invalid", raw });
