/**
 * The retry wrapper over an identity failure (domain/framework-error-http.ts):
 * `retry-exhausted` keeps the wrapped error only as `lastError`, which the
 * framework writes as the JSON of the whole error for an
 * `authority-unavailable` (messageOf). The classifier reads the cause back
 * from that JSON, so a wrapped failure answers its cause's own status
 * (unconfigured 503, federation-rejected 502, reauthorization 401, …) and
 * only an unreadable `lastError` falls back to the settled 403. None trips the
 * breaker or carries Retry-After.
 */

import { describe, expect, it } from "bun:test";
import {
  authorityChangedError,
  callerSafeAuthorityUnavailable,
  federationRejectedCause,
  type AuthorityUnavailableCause,
  type AuthorityUnavailableError,
  type FrameworkError,
} from "@fuguejs/framework";
import { classifyFrameworkError, type FrameworkErrorDetails } from "../framework-error-http.js";

/** The identity failure for `cause`; an authority-changed failure is built through its one construction. */
const failure = (cause: AuthorityUnavailableCause): FrameworkError =>
  cause.kind === "authority-changed"
    ? authorityChangedError("agent-x", cause.changes)
    : { kind: "authority-unavailable", scope: "msgraph:mail.send", agentClientId: "agent-x", cause };

/** `error` exhausted its retries, its lastError as the framework writes it for this kind (JSON of the whole error). */
const exhausted = (error: FrameworkError, lastError: string = JSON.stringify(error)): FrameworkError => ({
  kind: "retry-exhausted",
  nodeId: "n" as never,
  attempts: 3,
  lastError,
  rootErrorKind: "authority-unavailable",
});

const STATUS_BY_CAUSE: ReadonlyArray<readonly [AuthorityUnavailableCause, number]> = [
  [{ kind: "federation-grant-missing", grants: ["entra-exchange"] }, 403],
  [{ kind: "authority-unconfigured", missing: ["ENTRA_TENANT_ID"] }, 503],
  [federationRejectedCause("audience"), 502],
  [{ kind: "reauthorization-required", reason: "refused" }, 401],
  [{ kind: "capability-not-admitted" }, 403],
  [{ kind: "authority-changed", changes: [{ capability: "msgraph:mail.send", change: "mode-changed" }] }, 409],
];

describe("retry-exhausted rooted in authority-unavailable", () => {
  for (const [cause, status] of STATUS_BY_CAUSE) {
    it(`a wrapped ${cause.kind} answers ${status}, its unwrapped status, and does NOT trip the circuit`, () => {
      const wrapped = classifyFrameworkError(exhausted(failure(cause)));
      expect(wrapped).toEqual(classifyFrameworkError(failure(cause)));
      expect<number>(wrapped.status).toBe(status);
      expect(wrapped.countsAsCircuitFailure).toBe(false);
      expect(wrapped.retryAfterSeconds).toBeUndefined();
    });
  }

  it.each([
    ["free text", "node gave up"],
    ["JSON of another kind", JSON.stringify({ kind: "policy-refusal", scope: "msgraph:mail.send" })],
    ["an unknown cause kind", JSON.stringify({ kind: "authority-unavailable", cause: { kind: "toString" } })],
    ["a cause-less failure", JSON.stringify({ kind: "authority-unavailable" })],
    ["JSON null", "null"],
  ])("an unreadable lastError (%s) falls back to the settled 403, never 500", (_label, lastError) => {
    const c = classifyFrameworkError(exhausted(failure({ kind: "capability-not-admitted" }), lastError));
    expect(c).toEqual({ status: 403, countsAsCircuitFailure: false, disclosure: "curated" });
  });
});

/**
 * Compile-time pins, never called (#73): an identity failure's details take
 * only the framework's caller-safe cause, a proof minted by
 * callerSafeAuthorityUnavailable alone, so a full error's cause, its AADSTS
 * code and all, cannot be written into a caller's answer.
 */
const detailsPins = (e: AuthorityUnavailableError): void => {
  // @ts-expect-error a full error's cause is not caller-safe: the details require the framework's caller-safe view
  const leaked: FrameworkErrorDetails = { scope: e.scope, agentClientId: e.agentClientId, cause: e.cause };
  const caller = callerSafeAuthorityUnavailable(e);
  const safe: FrameworkErrorDetails = { scope: caller.scope, agentClientId: caller.agentClientId, cause: caller.cause };
  void [leaked, safe];
};
void detailsPins;
