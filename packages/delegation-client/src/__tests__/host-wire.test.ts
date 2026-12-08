/**
 * The client against the bodies the host actually serves: fixtures/host-wire.json,
 * which the host's contract test (packages/host/src/__tests__/delegation-client-wire.contract.test.ts)
 * serves through its real handlers and requires to stay equal. So this file
 * fails when the host publishes something the client no longer reads.
 *
 *   - each manifest reads as its delegation or refusal
 *   - each parked run reads as open (with the same presentation the manifest
 *     names), refused for each gap the host can name, or window-closed
 *   - a parked run with a claims challenge reads as open with the claims in
 *     its presentation; closed, it names none
 *   - the step-up refusal steps the manifest's presentation up to the claims
 *     the next token must carry, and the client's reading equals the
 *     framework's written form (ADR-0111)
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import hostWire from "./fixtures/host-wire.json" with { type: "json" };
import { claimsChallengeOf } from "../claims-challenge.js";
import { nextPresentation, reauthorizationOf, runDelegationOf } from "../requirement.js";

/** The golden file's two groups of bodies, each body kept as the unknown JSON the client must parse itself. */
const wire = z
  .object({ manifest: z.record(z.string(), z.unknown()), runStatus: z.record(z.string(), z.unknown()), refusal: z.record(z.string(), z.unknown()) })
  .parse(hostWire);
const body = (group: "manifest" | "runStatus" | "refusal", name: string): unknown => {
  if (!(name in wire[group])) throw new Error(`host-wire.json has no ${group}.${name}`);
  return wire[group][name];
};

const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const AUDIENCE = "b1b1b1b1-0000-4000-8000-000000000001";
const PRESENTATION = { tenant: TENANT, audience: AUDIENCE, scope: `api://${AUDIENCE}/access_agent` };

describe("the manifests the host serves", () => {
  test("a delegating DAG reads as its presentation", () => {
    expect<unknown>(runDelegationOf(body("manifest", "required"))).toEqual({ ok: true, value: { kind: "delegated", presentation: PRESENTATION } });
  });

  test("an unbrokered host reads as no delegation", () => {
    expect<unknown>(runDelegationOf(body("manifest", "unbrokered"))).toEqual({ ok: true, value: { kind: "none" } });
  });

  test("an agent the directory lost, and a dark delegation leg, read as the host's refusals", () => {
    expect<unknown>(runDelegationOf(body("manifest", "agentUnmapped"))).toEqual({ ok: false, error: { kind: "agent-unmapped" } });
    expect<unknown>(runDelegationOf(body("manifest", "delegationUnconfigured"))).toEqual({ ok: false, error: { kind: "delegation-unconfigured" } });
  });
});

describe("the parked runs the host serves", () => {
  test("an open window reads as the presentation the manifest names, at the run's own endpoint", () => {
    expect<unknown>(reauthorizationOf(body("runStatus", "open"))).toEqual({
      ok: true,
      value: {
        kind: "open",
        presentation: PRESENTATION,
        endpoint: "/runs/parked-fugue-agent-files/delegation",
        until: 1_900_000_600_000,
        nodeId: "read",
        capability: "msgraph:files.read",
        reason: "refused",
      },
    });
  });

  test("an open window over a gap reads as refused, naming the gap: the host sends no tenant or scope with it", () => {
    expect<unknown>(reauthorizationOf(body("runStatus", "openAgentUnmapped"))).toEqual({ ok: true, value: { kind: "refused", refusal: { kind: "agent-unmapped" } } });
    expect<unknown>(reauthorizationOf(body("runStatus", "openDelegationUnconfigured"))).toEqual({
      ok: true,
      value: { kind: "refused", refusal: { kind: "delegation-unconfigured" } },
    });
  });

  test("a closed window reads as closed, with its deadline", () => {
    expect<unknown>(reauthorizationOf(body("runStatus", "closed"))).toEqual({ ok: true, value: { kind: "window-closed", until: 1_900_000_600_000 } });
  });

  test("a run parked on a custody record the host could not open reads as open, naming custody-unopenable, and re-authorizes as any other", () => {
    expect<unknown>(reauthorizationOf(body("runStatus", "openCustodyUnopenable"))).toEqual({
      ok: true,
      value: {
        kind: "open",
        presentation: PRESENTATION,
        endpoint: "/runs/parked-fugue-agent-files/delegation",
        until: 1_900_000_600_000,
        nodeId: "read",
        capability: "msgraph:files.read",
        reason: "custody-unopenable",
      },
    });
  });
});

describe("a step-up the host asks for (ADR-0111)", () => {
  const CLAIMS = '{"access_token":{"capolids":{"essential":true,"values":["c4b6ea1c-1a5c-4f5d-8a3e-0e2f7c3b9d11"]}}}';

  test("the framework's written challenge is the one the client reads", () => {
    expect<unknown>(claimsChallengeOf(CLAIMS)).toBe(CLAIMS);
  });

  test("a parked run naming claims reads as open, the claims in its presentation", () => {
    expect<unknown>(reauthorizationOf(body("runStatus", "openSteppedUp"))).toEqual({
      ok: true,
      value: {
        kind: "open",
        presentation: { ...PRESENTATION, claims: CLAIMS },
        endpoint: "/runs/parked-fugue-agent-files/delegation",
        until: 1_900_000_600_000,
        nodeId: "read",
        capability: "msgraph:files.read",
        reason: "refused",
      },
    });
  });

  test("closed, the same run names no claims", () => {
    expect<unknown>(reauthorizationOf(body("runStatus", "closedSteppedUp"))).toEqual({ ok: true, value: { kind: "window-closed", until: 1_900_000_600_000 } });
  });

  test("the refused run start steps the manifest's presentation up to the claims the next token must carry", () => {
    const delegation = runDelegationOf(body("manifest", "required"));
    if (!delegation.ok || delegation.value.kind !== "delegated") throw new Error("the required manifest reads as delegated");
    expect<unknown>(nextPresentation(delegation.value.presentation, 403, body("refusal", "stepUp"))).toEqual({ ...PRESENTATION, claims: CLAIMS });
  });
});
