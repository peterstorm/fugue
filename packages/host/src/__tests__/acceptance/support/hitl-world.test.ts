/**
 * Self-test of the HITL world's per-testcase teardown: a world whose close
 * rejects must not leave the other worlds open or the clock frozen for every
 * later testcase in the process, and every failure must still be reported.
 * Also: surfacesOf hands the credential scan every surface the world
 * captures, the node-observation and proxy-error surfaces included.
 */

import { describe, expect, test } from "bun:test";
import { closeWorldsAndRestoreClock, surfacesOf, useWorldScope } from "./hitl-world.js";
import type { ClockAt } from "./hitl-world.js";
import { createCredentialLedger, findCredentialMaterial } from "./credential-sentinel.js";
import {
  createCapturingAuditSink,
  createCapturingLogger,
  createCapturingTracer,
  createInMemoryRedis,
  createRecordingBotConnector,
  createRecordingWebhookHttp,
} from "./identity-fakes.js";

type Teardown = {
  readonly events: readonly string[];
  readonly record: (event: string) => void;
  readonly closable: (name: string, fails?: Error) => { readonly close: () => Promise<void> } };

const recordingTeardown = (): Teardown => {
  const events: string[] = [];
  return {
    events,
    record: (event) => {
      events.push(event);
    },
    closable: (name, fails) => ({
      close: async () => {
        events.push(`close ${name}`);
        if (fails !== undefined) throw fails;
      },
    }),
  };
};

const rejectionOf = async (run: () => Promise<void>): Promise<unknown> => {
  try {
    await run();
  } catch (e) {
    return e;
  }
  throw new Error("expected the teardown to reject, and it resolved");
};

describe("closeWorldsAndRestoreClock", () => {
  test("closes every world in order, then restores the clock", async () => {
    const t = recordingTeardown();
    const clock = { restore: () => t.record("restore") };
    await closeWorldsAndRestoreClock([t.closable("a"), t.closable("b")], clock);
    expect(t.events).toEqual(["close a", "close b", "restore"]);
  });

  test("a rejecting close leaves no world open and the clock restored, and its failure is rethrown as it was", async () => {
    const t = recordingTeardown();
    const failure = new Error("world b failed to close");
    const clock = { restore: () => t.record("restore") };
    const thrown = await rejectionOf(() => closeWorldsAndRestoreClock([t.closable("a"), t.closable("b", failure), t.closable("c")], clock));
    expect(thrown).toBe(failure);
    expect(t.events).toEqual(["close a", "close b", "close c", "restore"]);
  });

  test("two rejecting closes leave no world open and the clock restored, and both failures are reported, in order, in one AggregateError", async () => {
    const t = recordingTeardown();
    const first = new Error("world a failed to close");
    const second = new Error("world c failed to close");
    const clock = { restore: () => t.record("restore") };
    const thrown = await rejectionOf(() =>
      closeWorldsAndRestoreClock([t.closable("a", first), t.closable("b"), t.closable("c", second)], clock),
    );
    expect(thrown).toBeInstanceOf(AggregateError);
    expect(thrown instanceof AggregateError ? thrown.errors : []).toEqual([first, second]);
    expect(t.events).toEqual(["close a", "close b", "close c", "restore"]);
  });

  test("with no controlled clock, every world is still closed", async () => {
    const t = recordingTeardown();
    const failure = new Error("world a failed to close");
    expect(await rejectionOf(() => closeWorldsAndRestoreClock([t.closable("a", failure), t.closable("b")], undefined))).toBe(failure);
    expect(t.events).toEqual(["close a", "close b"]);
  });
});

describe("surfacesOf", () => {
  /** Every source surfacesOf reads, empty, with `planted` on the named node-observation and proxy surfaces. */
  const sourcesWith = (planted: { readonly errors?: unknown; readonly handleFailures?: unknown; readonly handles?: unknown; readonly origins?: unknown }) => ({
    logger: createCapturingLogger(),
    tracer: createCapturingTracer(),
    audit: createCapturingAuditSink(),
    responses: [],
    storage: createInMemoryRedis(),
    notifications: [],
    bot: createRecordingBotConnector(),
    webhook: createRecordingWebhookHttp(),
    errors: planted.errors === undefined ? [] : [planted.errors],
    handleFailures: planted.handleFailures === undefined ? [] : [planted.handleFailures],
    handles: planted.handles === undefined ? [] : [planted.handles],
    origins: planted.origins === undefined ? [] : [planted.origins],
  });

  test("scans the proxy errors, the failures a handle answered, the handles a node was handed and the rest of its context", () => {
    const ledger = createCredentialLedger();
    const token = `eyJ.${ledger.sentinels["entra-user-token"]}.sig`;
    ledger.record("entra-user-token", token);
    const rows = [
      { planted: { errors: { kind: "proxy-failed", detail: token } }, surface: "errors" },
      { planted: { handleFailures: { kind: "authority-unavailable", message: token } }, surface: "errors" },
      { planted: { handles: { bearer: token } }, surface: "handles" },
      { planted: { origins: { authority: { presented: token } } }, surface: "origins" },
    ] as const;
    for (const row of rows) {
      const leaks = findCredentialMaterial(surfacesOf(sourcesWith(row.planted)), ledger.needles());
      expect(leaks.map((l) => l.surface)).toContain(row.surface);
    }
    expect(findCredentialMaterial(surfacesOf(sourcesWith({})), ledger.needles())).toEqual([]);
  });
});

describe("useWorldScope's controlled clock", () => {
  const scope = useWorldScope();

  test("a second controlClock in one testcase answers the first control, never a second clock the teardown would not restore", () => {
    const first: ClockAt = scope.controlClock();
    first.clock.advance(60_000);
    const second = scope.controlClock();
    expect(second).toBe(first);
    // The second call neither re-froze nor reset the clock the testcase moved.
    expect(Date.now()).toBe(first.t0 + 60_000);
  });

  test("after that testcase the teardown restored the wall clock", async () => {
    const before = Date.now();
    await Bun.sleep(5);
    expect(Date.now()).toBeGreaterThan(before);
  });
});
