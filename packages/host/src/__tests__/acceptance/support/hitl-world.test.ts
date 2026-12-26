/**
 * Self-test of the HITL world's per-testcase teardown: a world whose close
 * rejects must not leave the other worlds open or the clock frozen for every
 * later testcase in the process, and every failure must still be reported.
 * Also: surfacesOf hands the credential scan every surface the world
 * captures, the node-observation and proxy-error surfaces included.
 */

import { describe, expect, test } from "bun:test";
import { err, ok } from "@fuguejs/framework";
import type { HumanReviewNotifierPort } from "../../../hitl/ports.js";
import type { HitlDecision, RunNotification } from "../../../hitl/types.js";
import { reviewNotificationOf } from "../../../hitl/adapters/__tests__/fixtures/run-notifications.js";
import { parseHostConfig } from "../../../domain/config.js";
import { durationOfMs, epochMsOf } from "../../../domain/duration.js";
import { closeWorldsAndRestoreClock, useWorldScope } from "./world-scope.js";
import { createNodeObservation } from "./hitl-dags.js";
import { deployedCustodyMaxSec } from "./park-causes.js";
import { fanOutNotifier } from "./hitl-edges.js";
import { runKeyOf } from "./hitl-fixtures.js";
import { surfacesOf } from "./hitl-records.js";
import type { ClockAt } from "./world-scope.js";
import { custodyKeyOf, identityDeploymentOf } from "./acceptance-world.js";
import { SURFACE_NAMES, createCredentialLedger, findCredentialMaterial } from "./credential-sentinel.js";
import type { CredentialLedger, SurfaceName } from "./credential-sentinel.js";
import { unwrap } from "./parse.js";
import { createCapturingAuditSink, createCapturingLogger, createCapturingTracer } from "./capturing-sinks.js";
import { createInMemoryRedis } from "./in-memory-redis.js";
import { createRecordingBotConnector, createRecordingWebhookHttp } from "./notifier-fakes.js";
import { identityDeploymentEnv } from "./identity-deployment.js";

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
  type Sources = Parameters<typeof surfacesOf>[0];

  /** Every source surfacesOf reads, each empty and capturing. */
  const emptySources = (): Sources => ({
    logger: createCapturingLogger(),
    proxyLogger: createCapturingLogger(),
    tracer: createCapturingTracer(),
    audit: createCapturingAuditSink(),
    responses: [],
    storage: createInMemoryRedis(),
    notifications: [],
    bot: createRecordingBotConnector(),
    webhook: createRecordingWebhookHttp(),
    errors: [],
    handleFailures: [],
    handles: [],
    origins: [],
  });

  /** One source the world captures, the surface its routing must report a leak under, and how a token is planted on it. */
  type SourceRow = { readonly source: string; readonly surface: SurfaceName; readonly plant: (token: string) => Promise<Sources> };

  const planted = async (plant: (sources: Sources) => Promise<unknown> | void): Promise<Sources> => {
    const sources = emptySources();
    await plant(sources);
    return sources;
  };

  const SOURCE_ROWS: readonly SourceRow[] = [
    { source: "the worker logger's lines", surface: "logs", plant: (t) => planted((s) => s.logger.info("run admitted", { detail: t })) },
    { source: "proxyToWorker's logger lines", surface: "logs", plant: (t) => planted((s) => s.proxyLogger.warn("proxy hop", { detail: t })) },
    { source: "the audit records", surface: "audit", plant: (t) => planted((s) => s.audit.sink.info("audit", { detail: t })) },
    { source: "the tracer's spans", surface: "spans", plant: (t) => planted((s) => s.tracer.withSpan(t, "node", async () => undefined)) },
    { source: "a response's body text", surface: "httpResponses", plant: async (t) => ({ ...emptySources(), responses: [{ status: 200, text: t, json: {} }] }) },
    { source: "a response's parsed body", surface: "httpResponses", plant: async (t) => ({ ...emptySources(), responses: [{ status: 200, text: "{}", json: { detail: t } }] }) },
    { source: "the proxy errors", surface: "errors", plant: async (t) => ({ ...emptySources(), errors: [{ kind: "proxy-failed", detail: t }] }) },
    { source: "the failures a handle answered", surface: "errors", plant: async (t) => ({ ...emptySources(), handleFailures: [{ kind: "authority-unavailable", message: t }] }) },
    { source: "the handles a node was handed", surface: "handles", plant: async (t) => ({ ...emptySources(), handles: [{ bearer: t }] }) },
    { source: "the rest of a node's context", surface: "origins", plant: async (t) => ({ ...emptySources(), origins: [{ authority: { presented: t } }] }) },
    {
      source: "a record under the HITL keyspace",
      surface: "runRecords",
      plant: (t) => planted(async (s) => unwrap(await s.storage.redis.set(runKeyOf("run-1"), JSON.stringify({ detail: t })), "run record")),
    },
    {
      source: "a record under the custody keyspace",
      surface: "custodyAtRest",
      plant: (t) => planted(async (s) => unwrap(await s.storage.redis.set(custodyKeyOf("run-1"), JSON.stringify({ detail: t })), "custody record")),
    },
    { source: "a notification handed to the notifiers", surface: "notifications", plant: async (t) => ({ ...emptySources(), notifications: [{ detail: t }] }) },
    {
      source: "an activity the bot connector sent",
      surface: "notifications",
      plant: (t) => planted((s) => s.bot.sendToConversation({ serviceUrl: "https://smba.test/", conversationId: "19:c" }, { text: t })),
    },
    {
      source: "a body the webhook transport posted",
      surface: "notifications",
      plant: (t) => planted((s) => s.webhook.post("https://hooks.test/review", JSON.stringify({ detail: t }))),
    },
  ];

  const recordedToken = (): { readonly ledger: CredentialLedger; readonly token: string } => {
    const ledger = createCredentialLedger();
    const token = `eyJ.${ledger.sentinels["entra-user-token"]}.sig`;
    ledger.record("entra-user-token", token);
    return { ledger, token };
  };

  for (const row of SOURCE_ROWS) {
    test(`a credential on ${row.source} is reported under ${row.surface}, and under no other surface`, async () => {
      const { ledger, token } = recordedToken();
      const leaks = findCredentialMaterial(surfacesOf(await row.plant(token)), ledger.needles());
      expect(leaks.length).toBeGreaterThan(0);
      expect([...new Set(leaks.map((l) => l.surface))]).toEqual([row.surface]);
    });
  }

  test("every surface FR-022 names is fed by at least one source", () => {
    expect([...new Set(SOURCE_ROWS.map((r) => r.surface))].sort()).toEqual([...SURFACE_NAMES].sort());
  });

  test("empty sources carry no credential material", () => {
    const { ledger } = recordedToken();
    expect(findCredentialMaterial(surfacesOf(emptySources()), ledger.needles())).toEqual([]);
  });
});

describe("fanOutNotifier", () => {
  type Answer = Awaited<ReturnType<HumanReviewNotifierPort["notify"]>>;
  const notification: RunNotification = reviewNotificationOf();

  /** A renderer recording, under its name, each notification it was handed, answering `answer`. */
  const renderer = (name: string, handed: string[], answer: Answer): HumanReviewNotifierPort => ({
    notify: async (n) => {
      handed.push(`${name} ${n.runId}`);
      return answer;
    },
  });
  const failure = (operation: string): Answer => err({ kind: "notification-failed", operation });

  test("records each notification as handed over and hands it to every renderer, in order", async () => {
    const handed: string[] = [];
    const recorded: RunNotification[] = [];
    const answer = await fanOutNotifier([renderer("bot", handed, ok(undefined)), renderer("webhook", handed, ok(undefined))], recorded).notify(notification);
    expect(answer.ok).toBe(true);
    expect(handed).toEqual([`bot ${notification.runId}`, `webhook ${notification.runId}`]);
    expect(recorded).toEqual([notification]);
  });

  test("answers the first renderer's failure, after every renderer was handed the notification", async () => {
    const handed: string[] = [];
    const first = failure("webhook post");
    const notifier = fanOutNotifier([renderer("bot", handed, ok(undefined)), renderer("webhook", handed, first), renderer("third", handed, failure("third post"))], []);
    expect(await notifier.notify(notification)).toBe(first);
    expect(handed).toHaveLength(3);
  });

  test("shows a decision through every renderer that can", async () => {
    const shown: string[] = [];
    const showing = (name: string): HumanReviewNotifierPort => ({ ...renderer(name, [], ok(undefined)), showDecision: async ({ runId }) => { shown.push(`${name} ${runId}`); } });
    const decision: HitlDecision = { channel: "http", approver: { kind: "admin" }, action: { kind: "approve" }, decidedAtMs: epochMsOf(1) };
    await fanOutNotifier([renderer("webhook", [], ok(undefined)), showing("bot"), showing("third")], []).showDecision({ runId: notification.runId, nodeId: reviewNotificationOf().nodeId, decision });
    expect(shown).toEqual([`bot ${notification.runId}`, `third ${notification.runId}`]);
  });
});

describe("createNodeObservation", () => {
  test("the nodes append through the recorder and the read-only views show every record, in order", async () => {
    const observe = createNodeObservation();
    const hook = async (): Promise<void> => undefined;
    observe.hooks.set("send", hook);
    observe.recorder.ran("send");
    observe.recorder.ran("send");
    observe.recorder.handed(["handle-a", "member-a"], { origin: 1 });
    observe.recorder.handed(["handle-b"], { origin: 2 });
    observe.recorder.handleFailed({ kind: "failure" });
    expect(observe.recorder.hookOf("send")).toBe(hook);
    expect(observe.recorder.hookOf("read")).toBeUndefined();
    expect(Object.fromEntries(observe.nodeRuns)).toEqual({ send: 2 });
    expect(observe.handles).toEqual(["handle-a", "member-a", "handle-b"]);
    expect(observe.origins).toEqual([{ origin: 1 }, { origin: 2 }]);
    expect(observe.handleFailures).toEqual([{ kind: "failure" }]);
  });
});

describe("deployedCustodyMaxSec", () => {
  const configOf = (env: Readonly<Record<string, string>>) => unwrap(parseHostConfig({ ...identityDeploymentEnv(identityDeploymentOf({ mappedDags: [] })), ...env }), "host config");

  test("is DELEGATED_CUSTODY_MAX_SEC when the deployment sets it", () => {
    expect(deployedCustodyMaxSec(configOf({ DELEGATED_CUSTODY_MAX_SEC: "60" }))).toBe(60);
  });

  test("is the run TTL when DELEGATED_CUSTODY_MAX_SEC is unset and the run TTL is under seven days", () => {
    expect(deployedCustodyMaxSec(configOf({ HITL_RUN_TTL_SEC: "7200" }))).toBe(7200);
  });
});

describe("useWorldScope's controlled clock", () => {
  const scope = useWorldScope();

  test("a second controlClock in one testcase answers the first control, never a second clock the teardown would not restore", () => {
    const first: ClockAt = scope.controlClock();
    first.clock.advance(durationOfMs(60_000));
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
