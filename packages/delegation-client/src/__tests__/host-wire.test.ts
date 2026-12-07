/**
 * The client against the bodies the host actually serves: fixtures/host-wire.json,
 * which the host's contract test (packages/host/src/__tests__/delegation-client-wire.contract.test.ts)
 * serves through its real handlers and requires to stay equal. So this file
 * fails when the host publishes something the client no longer reads.
 *
 *   - each manifest reads as its delegation or refusal
 *   - each parked run reads as open (with the same presentation the manifest
 *     names), refused for each gap the host can name, or window-closed
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import hostWire from "./fixtures/host-wire.json" with { type: "json" };
import { reauthorizationOf, runDelegationOf } from "../requirement.js";

/** The golden file's two groups of bodies, each body kept as the unknown JSON the client must parse itself. */
const wire = z.object({ manifest: z.record(z.string(), z.unknown()), runStatus: z.record(z.string(), z.unknown()) }).parse(hostWire);
const body = (group: "manifest" | "runStatus", name: string): unknown => {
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
});
