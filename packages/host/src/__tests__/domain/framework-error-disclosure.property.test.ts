/**
 * `discloseFrameworkError` (domain/framework-error-http.ts, #59): what a run
 * that ended in a framework error may tell its caller.
 *
 * Every error below is built with a canary in the places only the operator may
 * read: node ids, a crash's message, an outage's hop and message, a retry
 * wrapper's `lastError`, a fan's secondaries. The DAG author's caller-facing
 * text and the identity and refusal fields carry none. The properties hold
 * across any stack of fan and retry wrappers:
 *
 *   - no caller-facing answer (message and details) carries the canary;
 *   - a server fault answers the generic message with no details, never at a
 *     4xx, and hands the operator a detail that does carry what it hid;
 *   - a fan answers exactly as its primary child does: the wrapper and its
 *     secondaries change nothing the caller reads.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { formatFrameworkError, frameworkError, nodeId, type FrameworkError } from "@fuguejs/framework";
import { classifyFrameworkError, discloseFrameworkError } from "../../domain/framework-error-http.js";
import { GENERIC_SERVER_FAULT_MESSAGE } from "../../domain/host-error.js";

const CANARY = "zqcanaryzq";

/** A node id the caller must never read: a valid id carrying the canary. */
const internalNodeId = fc.stringMatching(/^[a-z]{1,8}$/).map((s) => nodeId(`${s}-${CANARY}`));

/** Text only the operator may read. */
const internalText = fc.string({ maxLength: 40 }).map((s) => `${s} ${CANARY} ${s}`);

/** Text written for the caller: never the canary. */
const callerText = fc.string({ minLength: 1, maxLength: 40 }).filter((s) => !s.includes(CANARY));

/** Faults the host answers 500 or 503: their text is internal state. */
const fault: fc.Arbitrary<FrameworkError> = fc.oneof(
  fc.record({ nodeId: internalNodeId, message: internalText }).map(({ nodeId, message }): FrameworkError =>
    ({ kind: "node-crash", nodeId, message, retriability: "non-retriable" })),
  fc.record({ nodeId: internalNodeId, message: internalText }).map(({ nodeId, message }): FrameworkError =>
    ({ kind: "transient", nodeId, message })),
  fc.record({ nodeId: internalNodeId, message: internalText }).map(({ nodeId, message }): FrameworkError =>
    frameworkError.validation(nodeId, message, "body")),
  fc.record({ hop: internalText, message: internalText }).map(({ hop, message }): FrameworkError =>
    ({ kind: "infra-unreachable", operation: "downstream", hop, message })),
);

/** Settled answers: written for the caller, naming no internal state. */
const settled: fc.Arbitrary<FrameworkError> = fc.oneof(
  fc.constant<FrameworkError>({ kind: "policy-refusal", scope: "msgraph:mail.send", agentClientId: "agent-x" }),
  fc.constant<FrameworkError>({ kind: "downstream-denied", resource: "https://graph.microsoft.com", reason: "Graph denied (HTTP 403, Forbidden)" }),
  fc.constant<FrameworkError>({
    kind: "authority-unavailable",
    scope: "msgraph:mail.send",
    agentClientId: "agent-x",
    cause: { kind: "reauthorization-required", reason: "custody-expired" },
  }),
  fc.record({ nodeId: internalNodeId, field: fc.constantFrom("cvr", "email", "items"), message: callerText })
    .map(({ nodeId, field, message }) => frameworkError.requestRejected(nodeId, field, message)),
  fc.record({ nodeId: internalNodeId, reason: callerText }).map(({ nodeId, reason }): FrameworkError => ({ kind: "rejected", nodeId, reason })),
);

/** A fan whose lowest-index child failed with `primary`, beside a failed secondary. */
const fanOver = (primary: fc.Arbitrary<FrameworkError>): fc.Arbitrary<FrameworkError> =>
  fc.record({ nodeId: internalNodeId, primary, secondary: fault }).map(({ nodeId, primary, secondary }): FrameworkError => ({
    kind: "fan-child-failed",
    nodeId,
    primary: { index: 0 as never, error: primary },
    causes: { kind: "secondaries", secondary: [{ index: 1 as never, error: secondary }] },
  }));

/** `inner` exhausted its retries: only its kind survives, beside internal `lastError` text. */
const retriedOver = (inner: fc.Arbitrary<FrameworkError>): fc.Arbitrary<FrameworkError> =>
  fc.record({ nodeId: internalNodeId, attempts: fc.integer({ min: 2, max: 5 }), lastError: internalText, inner })
    .filter(({ inner }) => inner.kind !== "retry-exhausted")
    .map(({ nodeId, attempts, lastError, inner }): FrameworkError => ({
      kind: "retry-exhausted",
      nodeId,
      attempts,
      lastError,
      rootErrorKind: inner.kind as Exclude<FrameworkError["kind"], "retry-exhausted">,
    }));

/** Any base error under up to two wrapper layers. */
const runFailure: fc.Arbitrary<FrameworkError> = fc.letrec<{ error: FrameworkError }>((tie) => ({
  error: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    fault,
    settled,
    fanOver(tie("error")),
    retriedOver(tie("error")),
  ),
})).error;

/** Everything the caller reads of a disclosure: its line and its details. */
const callerFacing = (error: FrameworkError): string => {
  const disclosure = discloseFrameworkError(error);
  return JSON.stringify({ message: disclosure.message, details: disclosure.details });
};

describe("discloseFrameworkError (#59)", () => {
  it("no caller-facing answer carries a node id or internal text, under any stack of fan and retry wrappers", async () => {
    await fc.assert(fc.property(runFailure, (error) => {
      expect(callerFacing(error)).not.toContain(CANARY);
    }));
  });

  it("a server fault answers the generic message with no details at a 5xx, and its detail keeps what it hid", async () => {
    await fc.assert(fc.property(fault, (error) => {
      const disclosure = discloseFrameworkError(error);
      expect(disclosure).toMatchObject({ kind: "server-fault", message: GENERIC_SERVER_FAULT_MESSAGE });
      expect(disclosure).not.toHaveProperty("details");
      expect(disclosure.status).toBeGreaterThanOrEqual(500);
      if (disclosure.kind === "server-fault") expect(disclosure.detail).toContain(CANARY);
    }));
  });

  it("an answer below 500 is always client-safe: a caller-fault answer keeps its line", async () => {
    await fc.assert(fc.property(runFailure, (error) => {
      const disclosure = discloseFrameworkError(error);
      if (disclosure.status < 500) expect(disclosure.kind).toBe("client-safe");
      expect(disclosure.status).toBe(classifyFrameworkError(error).status);
    }));
  });

  it("a fan answers exactly as its primary child: the wrapper and its secondaries change nothing the caller reads", async () => {
    await fc.assert(fc.property(runFailure, fault, internalNodeId, (primary, secondary, mapNode) => {
      const fan: FrameworkError = {
        kind: "fan-child-failed",
        nodeId: mapNode,
        primary: { index: 0 as never, error: primary },
        causes: { kind: "secondaries", secondary: [{ index: 3 as never, error: secondary }] },
      };
      const { kind, status, message } = discloseFrameworkError(primary);
      expect(discloseFrameworkError(fan)).toMatchObject({ kind, status, message });
      expect(callerFacing(fan)).toBe(callerFacing(primary));
    }));
  });

  it("a rejected request answers 422 with the author's message alone and the field at fault", async () => {
    await fc.assert(fc.property(internalNodeId, callerText, (node, message) => {
      expect<unknown>(discloseFrameworkError(frameworkError.requestRejected(node, "cvr", message))).toEqual({
        kind: "client-safe",
        status: 422,
        message,
        details: { field: "cvr" },
      });
    }));
  });

  it("a run whose review nobody decided answers 403 and says so, not its node, and never counts against the breaker (ADR-0137)", async () => {
    await fc.assert(fc.property(internalNodeId, (node) => {
      const expired: FrameworkError = { kind: "review-expired", nodeId: node };
      expect<unknown>(discloseFrameworkError(expired)).toEqual({
        kind: "client-safe",
        status: 403,
        message: "Nobody decided this run's review in time, so the run ended.",
      });
      expect(classifyFrameworkError(expired).countsAsCircuitFailure).toBe(false);
    }));
  });

  it("a run its reviewer rejected answers 403 with their reason, not its node, and never counts against the breaker (ADR-0131)", async () => {
    await fc.assert(fc.property(internalNodeId, callerText, (node, reason) => {
      const rejected: FrameworkError = { kind: "rejected", nodeId: node, reason };
      expect<unknown>(discloseFrameworkError(rejected)).toEqual({
        kind: "client-safe",
        status: 403,
        message: `A reviewer rejected this run: ${reason}`,
      });
      expect(classifyFrameworkError(rejected).countsAsCircuitFailure).toBe(false);
    }));
  });

  it("a settled answer wrapped in a retry names its attempts and root kind, never its node or lastError", () => {
    const wrapped: FrameworkError = {
      kind: "retry-exhausted",
      nodeId: nodeId(`step-${CANARY}`),
      attempts: 3,
      lastError: `upstream said ${CANARY}`,
      rootErrorKind: "policy-refusal",
    };
    expect(discloseFrameworkError(wrapped)).toEqual({
      kind: "client-safe",
      status: 403,
      message: "the run gave up after 3 attempts (policy-refusal)",
    });
  });

  it("a usage limit answers 429 with its own line, naming the node that hit the ceiling so the caller can act on it (ADR-0112)", () => {
    const limits: readonly FrameworkError[] = [
      {
        kind: "llm-budget-exceeded",
        runId: "run-1" as never,
        nodeId: nodeId("summarize"),
        cause: { kind: "reached", ceiling: { kind: "calls", limit: 10 }, basis: "settled", observed: 10 },
      },
      {
        kind: "fan-budget-refused",
        nodeId: nodeId("per-company"),
        refusal: {
          axis: "calls",
          ceiling: { kind: "calls", limit: 10 },
          perChildEstimate: 2,
          estimatorApplied: "largest-seen",
          effectiveConcurrency: 2,
          completed: 3,
          remaining: 4,
          lowerBound: false,
          hint: "redeploy the DAG with a larger budget",
          scopePath: [],
        },
      },
    ];
    for (const limit of limits) {
      const disclosure = discloseFrameworkError(limit);
      expect(disclosure).toEqual({ kind: "client-safe", status: 429, message: formatFrameworkError(limit) });
      expect(disclosure.message).toContain(limit.kind === "fan-budget-refused" ? "per-company" : "summarize");
    }
  });
});
