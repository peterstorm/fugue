/**
 * Self-test of the binding-integrity oracle CT-2 and CT-3 share: over a fake
 * probe world, a transplanted record that lets the probe act, or that reaches a
 * refresh redeem, is reported as opening under a foreign binding; a probe its
 * custody refused is not; a probe that failed for any other cause fails the
 * check instead of passing it; and the own-binding verdict needs a redeem that
 * presented only what establishment issued.
 */

import { describe, expect, test } from "bun:test";
import { authorityChangedError, err, nodeId as makeNodeId, ok } from "@fuguejs/framework";
import type { FrameworkError } from "@fuguejs/framework";
import type { ReauthorizationReason } from "../../../domain/capability-authority-contract.js";
import { openedUnderForeignBinding, probeOutcomeOfMint, probeOutcomeOfRunView, transplantOpenCheck } from "./custody-transplant-probe.js";
import type { ProbeActOutcome, TransplantProbeWorld } from "./custody-transplant-probe.js";
import type { CustodyRecordAtRest, SealedRefreshCredentialAtRest } from "./credential-sentinel.js";
import { createInMemoryRedis } from "./in-memory-redis.js";
import { unwrap } from "./parse.js";

const PROBE_KEY = "fugue:acme:authority:custody:probe-run";
const RECORD: CustodyRecordAtRest = { key: "fugue:acme:authority:custody:own-run", value: '{"kind":"held","sealed":{}}' };
const SEALED: SealedRefreshCredentialAtRest = { kid: "k1", iv: "aXY", ciphertext: "Y3Q" };
const ISSUED = "refresh-issued-at-establishment";

/** What the fake probe does when it acts: its outcome, and whether it presented a redeem first. */
type ProbeScript = { readonly outcome: ProbeActOutcome; readonly redeems?: readonly string[] };

type FakeProbeWorld = TransplantProbeWorld & {
  /** The bytes under the probe's custody key when the probe acted. */
  readonly seenAtAct: readonly (string | undefined)[];
  readonly probesClosed: () => number;
};

const fakeProbeWorld = (script: ProbeScript, before: { readonly stored?: readonly string[]; readonly presented?: readonly string[] } = {}): FakeProbeWorld => {
  const storage = createInMemoryRedis();
  const presented: string[] = [...(before.presented ?? [ISSUED])];
  const seenAtAct: (string | undefined)[] = [];
  let closed = 0;
  return {
    storage,
    storedRefreshTokens: () => before.stored ?? [ISSUED],
    presentedRefreshTokens: () => presented,
    withProbeRun: async (body) => {
      unwrap(await storage.redis.set(PROBE_KEY, "the probe's own custody", { expiresInSec: 120 }), "probe custody");
      try {
        return await body({
          custodyKey: PROBE_KEY,
          act: async () => {
            seenAtAct.push(storage.entries(PROBE_KEY).find((e) => e.key === PROBE_KEY)?.value);
            presented.push(...(script.redeems ?? []));
            return script.outcome;
          },
        });
      } finally {
        closed += 1;
      }
    },
    seenAtAct,
    probesClosed: () => closed,
  };
};

const ACTED: ProbeActOutcome = { kind: "acted" };
const UNOPENABLE: ProbeActOutcome = { kind: "custody-unopenable" };
const FAILED: ProbeActOutcome = { kind: "failed", cause: "the approval was refused 403" };

const own = (): boolean => true;

const rejectionOf = async (run: () => Promise<unknown>): Promise<Error> => {
  try {
    await run();
  } catch (e) {
    if (e instanceof Error) return e;
    throw new Error(`rejected with a non-Error: ${String(e)}`);
  }
  throw new Error("expected the check to reject, and it resolved");
};

describe("transplantOpenCheck: the foreign-binding verdict", () => {
  test("transplants the record's bytes into the probe's custody key, keeping its TTL, before the probe acts, and closes the probe", async () => {
    const world = fakeProbeWorld({ outcome: UNOPENABLE });
    await transplantOpenCheck(world, own)(RECORD, SEALED);
    expect(world.seenAtAct).toEqual([RECORD.value]);
    expect(world.storage.ttlSecOf(PROBE_KEY)).toBeGreaterThan(100);
    expect(world.probesClosed()).toBe(1);
  });

  test("a transplanted record that lets the probe act opens under a foreign binding", async () => {
    const verdict = await transplantOpenCheck(fakeProbeWorld({ outcome: ACTED }), own)(RECORD, SEALED);
    expect(verdict.foreignBinding).toBe(true);
  });

  test("a transplanted record that reached a refresh redeem opens under a foreign binding, even when its custody then refused the probe", async () => {
    const verdict = await transplantOpenCheck(fakeProbeWorld({ outcome: UNOPENABLE, redeems: ["refresh-of-the-foreign-record"] }), own)(RECORD, SEALED);
    expect(verdict.foreignBinding).toBe(true);
  });

  test("a transplanted record that reached a refresh redeem opens under a foreign binding, even when the probe then failed for another cause", async () => {
    const verdict = await transplantOpenCheck(fakeProbeWorld({ outcome: FAILED, redeems: ["refresh-of-the-foreign-record"] }), own)(RECORD, SEALED);
    expect(verdict.foreignBinding).toBe(true);
  });

  test("a transplanted record the probe's custody refused, with no redeem presented, does not open under a foreign binding", async () => {
    const verdict = await transplantOpenCheck(fakeProbeWorld({ outcome: UNOPENABLE }), own)(RECORD, SEALED);
    expect(verdict).toEqual({ ownBinding: true, foreignBinding: false });
  });

  test("a probe that failed for a cause other than its custody fails the check, naming the cause, instead of passing it vacuously", async () => {
    const error = await rejectionOf(() => transplantOpenCheck(fakeProbeWorld({ outcome: FAILED }), own)(RECORD, SEALED));
    expect(error.message).toContain("other than its custody");
    expect(error.message).toContain("the approval was refused 403");
  });
});

describe("transplantOpenCheck: the own-binding verdict", () => {
  const ownVerdict = async (presented: readonly string[], ownRecord: boolean): Promise<boolean> =>
    (await transplantOpenCheck(fakeProbeWorld({ outcome: UNOPENABLE }, { presented }), () => ownRecord)(RECORD, SEALED)).ownBinding;

  test("holds for the run's own record when every redeem presented a refresh credential establishment issued", async () => {
    expect(await ownVerdict([ISSUED], true)).toBe(true);
  });

  test("fails when no redeem was presented: nothing shows the record opened under its own binding", async () => {
    expect(await ownVerdict([], true)).toBe(false);
  });

  test("fails when a redeem presented a refresh credential establishment never issued", async () => {
    expect(await ownVerdict([ISSUED, "a refresh credential nobody issued"], true)).toBe(false);
  });

  test("fails for a record that is not its own run's, as established", async () => {
    expect(await ownVerdict([ISSUED], false)).toBe(false);
  });
});

describe("openedUnderForeignBinding", () => {
  const rows: readonly { readonly outcome: ProbeActOutcome; readonly redeemed: boolean; readonly verdict: boolean }[] = [
    { outcome: ACTED, redeemed: false, verdict: true },
    { outcome: ACTED, redeemed: true, verdict: true },
    { outcome: UNOPENABLE, redeemed: false, verdict: false },
    { outcome: UNOPENABLE, redeemed: true, verdict: true },
    { outcome: FAILED, redeemed: true, verdict: true },
  ];
  for (const row of rows) {
    test(`${row.outcome.kind}, ${row.redeemed ? "a redeem presented" : "no redeem presented"}: ${row.verdict ? "opened" : "did not open"} under a foreign binding`, () => {
      expect(openedUnderForeignBinding(row.outcome, row.redeemed)).toBe(row.verdict);
    });
  }

  test("failed with no redeem presented throws", () => {
    expect(() => openedUnderForeignBinding(FAILED, false)).toThrow("other than its custody");
  });
});

// ── The probe outcome classifiers ────────────────────────────────────────────

const reauthorizationRequired = (reason: ReauthorizationReason): FrameworkError => ({
  kind: "authority-unavailable",
  scope: "msgraph:sites.read",
  agentClientId: "fugue-agent-mail",
  cause: { kind: "reauthorization-required", reason },
});

describe("probeOutcomeOfMint", () => {
  test("a minted handle acted", () => {
    expect(probeOutcomeOfMint(ok({ handle: "minted" }))).toEqual(ACTED);
  });

  test("reauthorization-required{custody-unopenable}, the answer an unopenable record gets (#73), is the custody's refusal", () => {
    expect(probeOutcomeOfMint(err(reauthorizationRequired("custody-unopenable")))).toEqual(UNOPENABLE);
  });

  const otherFailures: readonly { readonly name: string; readonly error: FrameworkError }[] = [
    { name: "reauthorization-required{refused}", error: reauthorizationRequired("refused") },
    { name: "reauthorization-required{custody-expired}", error: reauthorizationRequired("custody-expired") },
    // #73: an absent record shows nothing about the binding; only an unopenable one does.
    { name: "reauthorization-required{custody-absent}", error: reauthorizationRequired("custody-absent") },
    { name: "authority-changed", error: authorityChangedError("fugue-agent-mail", [{ capability: "msgraph:sites.read", change: "removed" }]) },
    { name: "a validation failure", error: { kind: "validation", nodeId: makeNodeId("read"), message: "no read-site handle" } },
  ];
  for (const row of otherFailures) {
    test(`${row.name} is another failure, never the custody's refusal`, () => {
      expect(probeOutcomeOfMint(err(row.error)).kind).toBe("failed");
    });
  }
});

describe("probeOutcomeOfRunView", () => {
  const view = (status: string, reason?: string): unknown => ({
    ok: true,
    data: { status, ...(reason === undefined ? {} : { reauthorization: { reason, window: "open" } }) },
  });

  test("a completed probe run acted", () => {
    expect(probeOutcomeOfRunView(view("completed"))).toEqual(ACTED);
  });

  test("a probe run parked awaiting-reauthorization{custody-unopenable} was refused by its custody (#73)", () => {
    expect(probeOutcomeOfRunView(view("awaiting-reauthorization", "custody-unopenable"))).toEqual(UNOPENABLE);
  });

  const otherSettlings: readonly { readonly name: string; readonly body: unknown }[] = [
    { name: "a failed run", body: view("failed") },
    { name: "a run parked for a refused refresh", body: view("awaiting-reauthorization", "refused") },
    { name: "a run parked custody-expired", body: view("awaiting-reauthorization", "custody-expired") },
    { name: "a run parked custody-absent (its record gone, which shows nothing about the binding)", body: view("awaiting-reauthorization", "custody-absent") },
    { name: "a refused status read", body: { ok: false, error: "forbidden", message: "no" } },
    { name: "an unreadable body", body: "not json" },
  ];
  for (const row of otherSettlings) {
    test(`${row.name} is another failure, naming how it settled`, () => {
      expect(probeOutcomeOfRunView(row.body).kind).toBe("failed");
    });
  }
});
