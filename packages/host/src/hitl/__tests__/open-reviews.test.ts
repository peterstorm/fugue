/** Which reviews an app that shows them itself is told of (ADR-0142). */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { err, nonEmptyString, ok } from "@fuguejs/framework";
import type { NodeId, Result, RunId } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import type { AuthIdentity, Team } from "../../domain/auth.js";
import { durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { internalInvariantViolated } from "../../domain/host-error.js";
import type { HostError } from "../../domain/host-error.js";
import { tenantId } from "../../domain/tenant.js";
import { collectLogs } from "../../adapters/__tests__/fixtures/log-capture.js";
import { createRedisDecisionStore } from "../adapters/decision-store.js";
import { createInMemoryHitlRedis } from "../adapters/__tests__/fixtures/in-memory-hitl-redis.js";
import { awaitedReviewOf, listOpenReviews } from "../open-reviews.js";
import { reviewWindowClosed } from "../review-window.js";
import type { RunStatus } from "../run-status.js";
import { tryRunTimestampMs } from "../types.js";
import type { RunMetadata } from "../types.js";
import { suspendedRecord } from "./fixtures/approval-service.js";
import { teamArb, unwrap } from "./fixtures/identity-generators.js";
import { createConcurrencyProbe } from "./fixtures/pipeline-probe.js";

type Ctx = Parameters<typeof listOpenReviews>[0];

const REVIEW = "review" as NodeId;
const WINDOW = durationOfSeconds(3_600);
const ADMIN: AuthIdentity = { kind: "admin" };
const teamToken = (team: Team): AuthIdentity => ({ kind: "team", team, label: "app" });
const at = (ms: number) => unwrap(tryRunTimestampMs(ms));

const suspended = (runId: string, over: Partial<RunMetadata> = {}): RunMetadata => suspendedRecord({ runId: runId as RunId, ...over });

/** The list over `stored` runs and one listed run whose record is gone, each gate named in `opened` awaiting a decision, asked at `nowMs`. */
const worldOf = async (stored: readonly (RunMetadata | { readonly runId: RunId; readonly unreadable: HostError })[], opened: readonly string[]) => {
  const decisions = createRedisDecisionStore(createInMemoryHitlRedis().redis, unwrap(tenantId("acme")), { ttlSec: 3_600 });
  const openings = new Map<string, string>();
  for (const runId of opened) openings.set(runId, unwrap(await decisions.preparePending(runId as RunId, REVIEW)).opening);
  const { logger, logs } = collectLogs();
  const getMetadata = async (runId: RunId): Promise<Result<RunMetadata | null, HostError>> => {
    const found = stored.find((run) => run.runId === runId);
    if (found === undefined) return ok(null);
    return "unreadable" in found ? err(found.unreadable) : ok(found);
  };
  const runStore: Ctx["runStore"] = { listActiveRunIds: async () => ok(["gone" as RunId, ...stored.map(({ runId }) => runId)]), getMetadata };
  const list = (identity: AuthIdentity = ADMIN, nowMs = 1, ports: { readonly runStore?: Partial<Ctx["runStore"]>; readonly decisions?: Partial<Ctx["decisions"]> } = {}) =>
    listOpenReviews({ runStore: { ...runStore, ...ports.runStore }, decisions: { ...decisions, ...ports.decisions }, clock: () => nowMs, runTtl: WINDOW, logger }, identity);
  return { decisions, openings, logs, list };
};

const idsOf = (listed: Awaited<ReturnType<typeof listOpenReviews>>): readonly string[] => unwrap(listed).map(({ runId }) => runId);

describe("the open reviews", () => {
  it("names each one as a decision names it, the one that closes first first", async () => {
    const { openings, list } = await worldOf([suspended("late", { updatedAtMs: at(500) }), suspended("early")], ["late", "early"]);
    expect<unknown>(unwrap(await list(ADMIN, 600))).toEqual([
      { runId: "early", dagId: "lead-desk", nodeId: "review", opening: openings.get("early"), prompt: "ok?", openUntil: 3_600_001 },
      { runId: "late", dagId: "lead-desk", nodeId: "review", opening: openings.get("late"), prompt: "ok?", openUntil: 3_600_500 },
    ]);
  });

  it("leaves out one that is decided, one whose gate is not open, and a run that is gone", async () => {
    const { decisions, list } = await worldOf([suspended("open"), suspended("decided"), suspended("gateless")], ["open", "decided"]);
    expect(idsOf(await list()).toSorted()).toEqual(["decided", "open"]);
    unwrap(await decisions.resolvePending("decided" as RunId, REVIEW, { action: { kind: "approve" }, channel: "http", approver: { kind: "admin" }, decidedAtMs: epochMsOf(1) }));
    expect(idsOf(await list())).toEqual(["open"]);
  });

  it("shows a team its own runs only, and the admin every team's", async () => {
    const { list } = await worldOf([suspended("sales-run"), suspended("ops-run", { ownerTeam: markTeam("ops") })], ["sales-run", "ops-run"]);
    expect(idsOf(await list(teamToken(markTeam("ops"))))).toEqual(["ops-run"]);
    expect(idsOf(await list(teamToken(markTeam("legal"))))).toEqual([]);
    expect(idsOf(await list()).toSorted()).toEqual(["ops-run", "sales-run"]);
  });

  it("leaves out a run that was sent back to its gate while it was read: its new opening belongs to another prompt", async () => {
    const { list } = await worldOf([], ["run-1"]);
    const reads = [suspended("run-1"), suspended("run-1", { updatedAtMs: at(2) })];
    const getMetadata = async (runId: RunId) => ok(runId === "run-1" ? (reads.shift() ?? null) : null);
    expect(idsOf(await list(ADMIN, 3, { runStore: { listActiveRunIds: async () => ok(["run-1" as RunId]), getMetadata } }))).toEqual([]);
  });

  it("leaves out a damaged record and says so", async () => {
    const damaged = await worldOf([{ runId: "torn" as RunId, unreadable: internalInvariantViolated("corrupt run meta", {}) }, suspended("open")], ["open"]);
    expect(idsOf(await damaged.list())).toEqual(["open"]);
    expect(damaged.logs).toMatchObject([{ level: "error", data: { runId: "torn" } }]);
  });

  it("pipelines every stage across runs instead of reading one run at a time (#237)", async () => {
    const world = await worldOf([suspended("a"), suspended("b")], ["a", "b"]);
    const probe = createConcurrencyProbe();
    const listed = await world.list(ADMIN, 1, {
      runStore: {
        listActiveRunIds: async () => ok(["a" as RunId, "b" as RunId]),
        getMetadata: (runId) => probe.measured("metadata", async () => ok(runId === "a" ? suspended("a") : suspended("b"))),
      },
      decisions: {
        getDecision: (runId, nodeId) => probe.measured("decision", () => world.decisions.getDecision(runId, nodeId)),
        getOpening: (runId, nodeId) => probe.measured("opening", () => world.decisions.getOpening(runId, nodeId)),
      },
    });

    expect(idsOf(listed).toSorted()).toEqual(["a", "b"]);
    expect([probe.peak("metadata"), probe.peak("decision"), probe.peak("opening")]).toEqual([2, 2, 2]);
  });

  it("answers no list when a read fails, whichever it is", async () => {
    const down = err({ kind: "redis-unavailable", operation: "GET" } as const satisfies HostError);
    const { list, logs } = await worldOf([suspended("open")], ["open"]);
    const failing = async () => down;
    const cases = [{ runStore: { listActiveRunIds: failing } }, { runStore: { getMetadata: failing } }, { decisions: { getDecision: failing } }, { decisions: { getOpening: failing } }];
    for (const ports of cases) expect(await list(ADMIN, 1, ports)).toEqual(down);
    const answers = [ok(suspended("open")), down];
    const failingAgain = { listActiveRunIds: async () => ok(["open" as RunId]), getMetadata: async () => answers.shift() ?? ok(null) };
    expect(await list(ADMIN, 1, { runStore: failingAgain })).toEqual(down);
    expect(logs.map(({ msg }) => msg)).toEqual([...cases, failingAgain].map(() => "hitl: listing the open reviews failed"));
  });
});

describe("awaitedReviewOf", () => {
  const elapsed = fc.oneof(fc.nat(10_000_000), fc.constantFrom(WINDOW - 1, WINDOW, WINDOW + 1));

  it("a review is shown exactly until the sweep would end its run", async () => {
    await fc.assert(fc.property(elapsed, elapsed, (sinceMs, passedMs) => {
      const record = suspended("r", { updatedAtMs: at(sinceMs) });
      const nowMs = epochMsOf(sinceMs + passedMs);
      expect(awaitedReviewOf(record, ADMIN, WINDOW, nowMs) === undefined).toBe(reviewWindowClosed(record, WINDOW, nowMs));
    }));
  });

  it("no team sees another's, whatever the time", async () => {
    await fc.assert(fc.property(teamArb, teamArb, elapsed, (owner, asking, passedMs) => {
      const shown = awaitedReviewOf(suspended("r", { ownerTeam: owner }), teamToken(asking), WINDOW, epochMsOf(1 + passedMs));
      if (owner !== asking) expect(shown).toBeUndefined();
    }));
  });

  it("a run that waits at no gate has none", async () => {
    const others: readonly RunStatus[] = [
      { kind: "queued" }, { kind: "running" }, { kind: "completed", output: nonEmptyString("x") }, { kind: "reauthorized", nodeId: REVIEW },
    ];
    for (const status of others) expect(awaitedReviewOf(suspended("r", { status }), ADMIN, WINDOW, epochMsOf(1))).toBeUndefined();
  });
});
