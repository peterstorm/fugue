/**
 * Unit tests for run-authority-lifecycle.ts, the INV-4, INV-6 and INV-7 owner.
 * Its dependencies are ports and functions, so most are a plain fake here:
 * establish answers from a script, custody is a Map behind `delete`, forRun
 * counts its handles, the clock ticks a second per read. reestablish answers a
 * scripted fault, or else is the real reestablishDelegation over fake realm,
 * Entra and custody-read ports, so the renewed authority is production's, not
 * a copy of its pipeline. Plans, accesses and catalogs come from the shared
 * kit (fixtures/capability-authority-kit.ts) and the delegating leg from
 * fixtures/delegation-deployment.ts. The matrices (custody-release,
 * minting-handle, custody-reestablishment) drive the same owner over the real
 * establishment adapters and custody store.
 *
 * Every behaviour of the RunAuthorityLifecycle interface:
 *
 *   - withEstablishedAuthority: binds a decided plan or establishes a pending
 *     one; the body's deadline is the established runDeadlineMs (delegated) or
 *     addDuration(the one clock read after bind, window); one forRun handle iff
 *     brokered; released by the body's ending, by a rejected body
 *     (sync-ended{failed}, rethrown) and by a failed establishment
 *     (abandoned{sync, establish}, answered as its refusal)
 *   - establishForRecord: establish → persist(bound); either failing releases
 *     (abandoned{hitl, establish | persist}); no handle, no release on success
 *   - withRecordedAuthority: the drift check against the boot BrokeringNow
 *     first (Err: no handle, no body), then one handle iff brokered
 *   - reauthorize: the re-establishment's answer, NOTHING written, never a
 *     release; an Err is refused and logged
 *   - endRun: release by releaseCauseOf(hitl-ended{ending}); never rejects
 *   - release: unconditional, one delete per ending; a failing delete is
 *     release-failed with one error log (runId, cause, error kind), and never
 *     changes what a failed establishment or persist answers (its refusal or
 *     persist-failed)
 *   - every establishment fault is logged with the run id (IN-34), a custody
 *     defect at error and answered 500
 *   - mintingAuthorityOf: undefined exactly for an unbrokered run
 */

import { describe, expect, test } from "bun:test";
import { err, nodeId, ok, runId, type CapabilityBroker, type RunId, type ScopedLlmMeter } from "@fuguejs/framework";
import { createCustodyCipher } from "../custody-cipher.js";
import { reestablishDelegation } from "../delegation-establishment.js";
import { createRunAuthorityLifecycle, mintingAuthorityOf } from "../run-authority-lifecycle.js";
import {
  appAccessFor,
  CATALOG,
  credentialOf,
  delegatingAccessFor,
  entraIdentityOf,
  initiatorOf,
  MAIL_SEND,
  SITES_READ,
  TENANT,
  unwrap,
} from "./fixtures/capability-authority-kit.js";
import { custodyKeyringOf } from "./fixtures/custody-keyring.js";
import { admittedRunOf, brokeringOver, delegationDeploymentOf, grantCarrying } from "./fixtures/delegation-deployment.js";
import { realmAssertionFor } from "./fixtures/token-request.js";
import type { AgentClientId } from "../../domain/auth.js";
import type { EstablishmentFault } from "../../domain/capability-authority-contract.js";
import { parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import type { HitlRunEnding, ReestablishDelegationDeps, RunAuthorityLifecycleDeps } from "../../domain/delegated-custody-contract.js";
import { addDuration, durationOfMs, epochMsOf } from "../../domain/duration.js";
import { httpStatusFor, type HostError } from "../../domain/host-error.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import { boundFromEstablishment } from "../../domain/bound-authority.js";
import { boundAs, expectDelegatedBound } from "../../domain/__tests__/fixtures/admitted-run.js";
import { originOf } from "../../domain/run-authority-views.js";
import { unbrokeredAccessOf } from "../../domain/run-access.js";
import type {
  AdmittedRun,
  AuthorizedRun,
  BoundAuthority,
  BrokeringNow,
  PendingPlan,
  RawCapabilityRequirement,
  RunAuthority,
  RunAuthorityPlan,
  RunMintingAuthority,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
} from "../../domain/run-authority-contract.js";
import type { EpochMs } from "../../domain/primitives.js";
import type { LogPort } from "../../ports.js";

// ── Plans ────────────────────────────────────────────────────────────────────

const START = 1_800_000_000_000;
const SPAN = durationOfMs(900_000);
const STORE_DOWN: HostError = { kind: "redis-unavailable", operation: "custody delete" };

const agentId = "agent-unit" as AgentClientId;
const AGENT_APP = "a9a9a9a9-0000-4000-8000-000000000009";

/** The delegating leg both establishments run under: custody held at most two minutes. */
const DEPLOYMENT = delegationDeploymentOf({ tenant: TENANT, agent: agentId, agentApp: AGENT_APP, maxSec: 120, delegated: { [SITES_READ]: "graph" } });
const MAX = DEPLOYMENT.leg.delegation.maxSec;

/** The boot catalog is the kit's; the drifted one has moved SITES_READ to app authority. */
const BOOT_CATALOG = CATALOG;
const DRIFTED_CATALOG = unwrap(parseCapabilityCatalog({ [SITES_READ]: { authority: "app", resource: "graph" } }), "drifted catalog");
/** A delegated requirement and an app one of BOOT_CATALOG. */
const SITES: RawCapabilityRequirement = { nodeId: nodeId("sites"), capability: SITES_READ };
const MAIL: RawCapabilityRequirement = { nodeId: nodeId("mail"), capability: MAIL_SEND };

const delegatingAccess = delegatingAccessFor([SITES_READ, MAIL_SEND]);
const appAccess = appAccessFor([MAIL_SEND]);

const user = initiatorOf("realm-sub-7", "7a7a7a7a-0000-4000-8000-000000000007");
const grant = grantCarrying("unit-user-token");
/** The cipher re-establishment seals each renewed custody under. */
const CIPHER = createCustodyCipher(custodyKeyringOf());

type Kind = "user-delegated" | "user-app" | "agent" | "unbrokered";

const decided: Readonly<Record<Exclude<Kind, "user-delegated">, Exclude<RunAuthority, { readonly kind: "user-delegated" }>>> = {
  "user-app": { kind: "user-app", agentClientId: agentId, initiator: user, access: appAccess },
  agent: { kind: "agent", agentClientId: agentId, access: appAccess },
  unbrokered: { kind: "unbrokered", principal: { kind: "user", initiator: user }, access: unbrokeredAccessOf([SITES]) },
};

const pending: PendingPlan = { kind: "user-delegated-pending", agentClientId: agentId, initiator: user, access: delegatingAccess, grant };

const planFor = (kind: Kind): RunAuthorityPlan => (kind === "user-delegated" ? pending : decided[kind]);

/** `kind`'s plan admitted under run id `id` (fixtures/delegation-deployment.ts's admittedRunOf). */
const admitted = (kind: Kind, id: string = kind): AdmittedRun => admittedRunOf(planFor(kind), runId(id));

const recordOf = (kind: Exclude<Kind, "user-delegated">, id: string = kind): BoundAuthority =>
  boundAs(runId(id), decided[kind]);

// ── Fakes for every dependency ───────────────────────────────────────────────

type Logged = { readonly level: "info" | "warn" | "error"; readonly msg: string; readonly data?: Record<string, unknown> };

type Script = {
  /** What establish answers; undefined establishes (custody "held"). */
  establishFault?: EstablishmentFault;
  establishThrows?: Error;
  /** What reestablish answers; undefined is the real reestablishDelegation's answer over reestablishPorts. */
  reestablishFault?: EstablishmentFault;
  deleteFails?: boolean;
  brokering?: BrokeringNow;
};

const unreached = async (): Promise<never> => {
  throw new Error("re-establishment never acquires app authority nor redeems");
};

/**
 * The ports the real reestablishDelegation runs over: the realm mints the
 * agent's assertion, Entra exchanges the presented grant for a fresh refresh
 * credential, and the custody read answers absent (every custody state
 * permits a re-establishment, and it writes nothing either way).
 */
const reestablishPorts = (now: () => EpochMs): ReestablishDelegationDeps => ({
  identityOf: () => ok(entraIdentityOf(AGENT_APP)),
  assignedScopes: () => new Set([SITES_READ, MAIL_SEND]),
  mint: { mintFederationAssertion: async (_agent, capability) => ok(realmAssertionFor(capability)) },
  entra: {
    acquireApp: unreached,
    establishDelegation: async () => ok({ access: credentialOf("unit-access"), refresh: redactSecret("unit-refresh") }),
    redeemDelegation: unreached,
  },
  cipher: CIPHER,
  custody: { get: async () => ok({ kind: "absent" }) },
  leg: DEPLOYMENT.leg,
  now,
});

const fakes = (script: Script = {}) => {
  let clock = START;
  const clockReads: EpochMs[] = [];
  const custody = new Map<RunId, string>();
  const established: RunId[] = [];
  /** Each bound establish answered, the very object, so a test can follow it to forRun. */
  const establishedBounds: BoundAuthority<UserDelegatedAuthority>[] = [];
  const reestablished: { readonly bound: BoundAuthority<UserDelegatedAuthority>; readonly grant: VerifiedDelegationGrant }[] = [];
  const deleted: RunId[] = [];
  const handles: { readonly bound: BoundAuthority; readonly minting: RunMintingAuthority }[] = [];
  const logged: Logged[] = [];

  const now = (): EpochMs => {
    const read = epochMsOf(clock);
    clockReads.push(read);
    clock += 1_000;
    return read;
  };
  const log = (level: Logged["level"]) => (msg: string, data?: Record<string, unknown>) => void logged.push({ level, msg, ...(data !== undefined ? { data } : {}) });
  const logger: LogPort = { info: log("info"), warn: log("warn"), error: log("error") };

  const deps: RunAuthorityLifecycleDeps = {
    establish: async (run, window) => {
      established.push(run.runId);
      if (script.establishThrows !== undefined) throw script.establishThrows;
      if (script.establishFault !== undefined) return err(script.establishFault);
      custody.set(run.runId, "held");
      const bound = boundFromEstablishment(run, now(), window, MAX);
      establishedBounds.push(bound);
      return ok(bound);
    },
    reestablish: async (bound, presented) => {
      reestablished.push({ bound, grant: presented });
      if (script.reestablishFault !== undefined) return err(script.reestablishFault);
      return reestablishDelegation(logger)(reestablishPorts(now), bound, presented);
    },
    brokering: script.brokering ?? brokeringOver(BOOT_CATALOG),
    capabilityAuthority: {
      forRun: (bound) => {
        const minting = { broker: { n: handles.length } as unknown as CapabilityBroker, origin: originOf(bound.authority) };
        handles.push({ bound, minting });
        return minting;
      },
    },
    custody: {
      delete: async (id) => {
        deleted.push(id);
        if (script.deleteFails === true) return err(STORE_DOWN);
        custody.delete(id);
        return ok(undefined);
      },
    },
    logger,
    now,
  };

  return {
    lifecycle: createRunAuthorityLifecycle(deps),
    custody,
    clockReads,
    established,
    establishedBounds,
    reestablished,
    deleted,
    handles,
    logged,
    at: (level: Logged["level"]) => logged.filter((line) => line.level === level),
    released: () => logged.flatMap(({ data }) => (data?.["cause"] !== undefined ? [data["cause"]] : [])),
  };
};

/** One run and deadline a body was given. */
type Seen = { readonly run: AuthorizedRun; readonly deadlineMs: EpochMs };

/** A body that records each run and deadline it is given in `seen`, and settles with `outcome`. */
const recordingBody = (outcome: "completed" | "failed" | "aborted" = "completed") => {
  const seen: Seen[] = [];
  const body = async (run: AuthorizedRun, deadlineMs: EpochMs) => {
    seen.push({ run, deadlineMs });
    return { ending: { outcome }, value: outcome.length };
  };
  return { body, seen };
};

/** A delegated run's bound, established for its record (custody held). */
const delegatedRecord = async (world: ReturnType<typeof fakes>, id = "recorded"): Promise<BoundAuthority<UserDelegatedAuthority>> => {
  let captured: BoundAuthority | undefined;
  const result = await world.lifecycle.establishForRecord(admitted("user-delegated", id), SPAN, async (bound) => {
    captured = bound;
    return ok(undefined);
  });
  const bound = captured;
  if (!result.ok || bound === undefined) throw new Error("expected a recorded run");
  expectDelegatedBound(bound);
  return bound;
};

const firstOf = <T>(items: readonly T[]): T => {
  const [first] = items;
  if (first === undefined) throw new Error("expected at least one item");
  return first;
};

// ── withEstablishedAuthority ─────────────────────────────────────────────────

describe("withEstablishedAuthority", () => {
  test("a pending plan is established; the body runs to the established runDeadlineMs, not now + window", async () => {
    const world = fakes();
    const { body, seen } = recordingBody();
    const result = await world.lifecycle.withEstablishedAuthority(admitted("user-delegated"), SPAN, body);

    expect(result).toEqual(ok("completed".length));
    expect(world.established).toEqual([runId("user-delegated")]);
    const [establishedAt, afterBind] = world.clockReads;
    const { run, deadlineMs } = firstOf(seen);
    expect(run.kind === "brokered" && run.authority.kind === "user-delegated" ? run.authority.delegation.runDeadlineMs : undefined).toBe(deadlineMs);
    expect(deadlineMs).toBe(addDuration(establishedAt as EpochMs, SPAN));
    expect(deadlineMs).not.toBe(addDuration(afterBind as EpochMs, SPAN));
  });

  test.each(["user-app", "agent", "unbrokered"] as const)("a %s plan is bound, never established; its deadline is the one clock read after bind + window", async (kind) => {
    const world = fakes();
    const { body, seen } = recordingBody();
    await world.lifecycle.withEstablishedAuthority(admitted(kind), SPAN, body);

    expect(world.established).toEqual([]);
    expect(world.clockReads).toHaveLength(1);
    expect(firstOf(seen).deadlineMs).toBe(addDuration(firstOf(world.clockReads), SPAN));
    expect<unknown>(firstOf(seen).run.authority).toEqual(decided[kind]);
  });

  test.each(["user-delegated", "user-app", "agent"] as const)("a %s bracket builds exactly one handle over its own bound, and the body holds it", async (kind) => {
    const world = fakes();
    const { body, seen } = recordingBody();
    await world.lifecycle.withEstablishedAuthority(admitted(kind), SPAN, body);

    const handle = firstOf(world.handles);
    const { run } = firstOf(seen);
    expect(world.handles).toHaveLength(1);
    expect(handle.bound.runId).toBe(runId(kind));
    expect(run.kind).toBe("brokered");
    expect(run.authority).toBe(handle.bound.authority);
    expect(run.kind === "brokered" ? run.minting : undefined).toBe(handle.minting);
  });

  test("forRun receives the very bound establishment produced, with the run's own id", async () => {
    const world = fakes();
    await world.lifecycle.withEstablishedAuthority(admitted("user-delegated"), SPAN, recordingBody().body);

    const handle = firstOf(world.handles);
    expect(handle.bound).toBe(firstOf(world.establishedBounds));
    expect(handle.bound.runId).toBe(runId("user-delegated"));
  });

  test.each(["user-app", "agent"] as const)("forRun receives the bound admission produced for a %s run: the admitted plan itself, under the run's own id", async (kind) => {
    const world = fakes();
    const run = admitted(kind);
    await world.lifecycle.withEstablishedAuthority(run, SPAN, recordingBody().body);

    const handle = firstOf(world.handles);
    expect<unknown>(handle.bound.authority).toBe(run.plan);
    expect(handle.bound.runId).toBe(runId(kind));
  });

  test("a HITL slice's forRun receives the very bound establishForRecord persisted", async () => {
    const world = fakes();
    const bound = await delegatedRecord(world);
    await world.lifecycle.withRecordedAuthority(bound, [SITES], async () => undefined);

    expect(firstOf(world.handles).bound).toBe(bound);
    expect(bound).toBe(firstOf(world.establishedBounds));
  });

  test("an unbrokered bracket builds no handle", async () => {
    const world = fakes();
    const { body, seen } = recordingBody();
    await world.lifecycle.withEstablishedAuthority(admitted("unbrokered"), SPAN, body);

    expect(world.handles).toEqual([]);
    expect<unknown>(firstOf(seen).run).toEqual({ kind: "unbrokered", authority: decided.unbrokered });
  });

  test.each(["completed", "failed", "aborted"] as const)("a body settled %s is released after it ran, by sync-ended{%s}", async (outcome) => {
    const world = fakes();
    const heldDuringBody: boolean[] = [];
    await world.lifecycle.withEstablishedAuthority(admitted("user-delegated"), SPAN, async () => {
      heldDuringBody.push(world.custody.has(runId("user-delegated")));
      return { ending: { outcome }, value: null };
    });

    expect(heldDuringBody).toEqual([true]);
    expect(world.custody.size).toBe(0);
    expect(world.deleted).toEqual([runId("user-delegated")]);
    expect(world.released()).toEqual([{ kind: "sync-ended", outcome }]);
    expect(world.at("info").map(({ data }) => data)).toEqual([{ runId: runId("user-delegated"), cause: { kind: "sync-ended", outcome } }]);
  });

  test.each(["user-app", "agent", "unbrokered"] as const)("a %s run, which never held custody, still costs one delete", async (kind) => {
    const world = fakes();
    await world.lifecycle.withEstablishedAuthority(admitted(kind), SPAN, recordingBody("aborted").body);

    expect(world.deleted).toEqual([runId(kind)]);
    expect(world.released()).toEqual([{ kind: "sync-ended", outcome: "aborted" }]);
  });

  test("a rejected body is released as sync-ended{failed}; the same rejection propagates", async () => {
    const world = fakes();
    const crash = new Error("node crashed");
    const attempt = world.lifecycle.withEstablishedAuthority(admitted("user-delegated"), SPAN, async () => {
      throw crash;
    });

    await expect(attempt).rejects.toBe(crash);
    expect(world.custody.size).toBe(0);
    expect(world.deleted).toEqual([runId("user-delegated")]);
    expect(world.released()).toEqual([{ kind: "sync-ended", outcome: "failed" }]);
  });

  test("a body that throws before returning a promise is released as rejected too", async () => {
    const world = fakes();
    const crash = new Error("synchronous throw");
    const attempt = world.lifecycle.withEstablishedAuthority(admitted("agent"), SPAN, () => {
      throw crash;
    });

    await expect(attempt).rejects.toBe(crash);
    expect(world.released()).toEqual([{ kind: "sync-ended", outcome: "failed" }]);
  });

  test("a failed establishment: no body, no handle, released abandoned{sync, establish}, answered and logged with the run id", async () => {
    const fault: EstablishmentFault = { kind: "unreachable", hop: "entra", cause: { kind: "timeout" } };
    const world = fakes({ establishFault: fault });
    const { body, seen } = recordingBody();
    const result = await world.lifecycle.withEstablishedAuthority(admitted("user-delegated"), SPAN, body);

    expect(result).toEqual(err({ kind: "delegation-not-established", reason: "unreachable" }));
    expect(seen).toEqual([]);
    expect(world.handles).toEqual([]);
    expect(world.deleted).toEqual([runId("user-delegated")]);
    expect(world.released()).toEqual([{ kind: "establishment-abandoned", path: "sync", step: "establish" }]);
    expect(world.at("warn").map(({ data }) => data)).toEqual([{ runId: runId("user-delegated"), fault }]);
    expect(world.at("error")).toEqual([]);
  });

  test("an establishment custody-defect is answered 500 and logged once, at error, with the run id", async () => {
    const fault: EstablishmentFault = { kind: "custody-defect", fault: "cap-exceeded" };
    const world = fakes({ establishFault: fault });
    const result = await world.lifecycle.withEstablishedAuthority(admitted("user-delegated"), SPAN, recordingBody().body);

    const refusal = { kind: "delegation-not-established", reason: "defect" } as const;
    expect(result).toEqual(err(refusal));
    expect(httpStatusFor({ kind: "run-authority-refused", refusal })).toBe(500);
    expect(world.at("error").map(({ data }) => data)).toEqual([{ runId: runId("user-delegated"), fault }]);
    expect(world.at("warn")).toEqual([]);
  });

  test("an establishment that rejects is released abandoned{sync, establish}; the rejection propagates", async () => {
    const thrown = new Error("transport threw");
    const world = fakes({ establishThrows: thrown });

    await expect(world.lifecycle.withEstablishedAuthority(admitted("user-delegated"), SPAN, recordingBody().body)).rejects.toBe(thrown);
    expect(world.deleted).toEqual([runId("user-delegated")]);
    expect(world.released()).toEqual([{ kind: "establishment-abandoned", path: "sync", step: "establish" }]);
  });

  test("a failed establishment whose release delete also fails still answers its refusal: one error log for the release, one warn for the fault", async () => {
    const fault: EstablishmentFault = { kind: "unreachable", hop: "entra", cause: { kind: "timeout" } };
    const world = fakes({ establishFault: fault, deleteFails: true });
    const { body, seen } = recordingBody();
    const result = await world.lifecycle.withEstablishedAuthority(admitted("user-delegated"), SPAN, body);

    expect(result).toEqual(err({ kind: "delegation-not-established", reason: "unreachable" }));
    expect(seen).toEqual([]);
    expect(world.handles).toEqual([]);
    expect(world.deleted).toEqual([runId("user-delegated")]);
    expect(world.at("error").map(({ data }) => data)).toEqual([
      { runId: runId("user-delegated"), cause: { kind: "establishment-abandoned", path: "sync", step: "establish" }, error: "redis-unavailable" },
    ]);
    expect(world.at("warn").map(({ data }) => data)).toEqual([{ runId: runId("user-delegated"), fault }]);
    expect(world.at("info")).toEqual([]);
  });

  test("a failing delete never fails the run: the body's value is answered and one error log names runId, cause and error kind", async () => {
    const world = fakes({ deleteFails: true });
    const result = await world.lifecycle.withEstablishedAuthority(admitted("user-delegated"), SPAN, recordingBody("failed").body);

    expect(result).toEqual(ok("failed".length));
    expect(world.at("error").map(({ data }) => data)).toEqual([
      { runId: runId("user-delegated"), cause: { kind: "sync-ended", outcome: "failed" }, error: "redis-unavailable" },
    ]);
  });
});

// ── establishForRecord ───────────────────────────────────────────────────────

describe("establishForRecord", () => {
  test("a pending plan is established and persisted with its bound; custody is kept, no handle", async () => {
    const world = fakes();
    const persisted: BoundAuthority[] = [];
    const result = await world.lifecycle.establishForRecord(admitted("user-delegated"), SPAN, async (bound) => {
      persisted.push(bound);
      return ok("record-written");
    });

    expect(result).toEqual(ok("record-written"));
    expect(persisted.map(({ runId: id, authority }) => [id, authority.kind])).toEqual([[runId("user-delegated"), "user-delegated"]]);
    expect(world.custody.has(runId("user-delegated"))).toBe(true);
    expect(world.handles).toEqual([]);
    expect(world.deleted).toEqual([]);
  });

  test("a decided plan is persisted as its own bound authority: no establishment, no release", async () => {
    const world = fakes();
    const persisted: BoundAuthority[] = [];
    await world.lifecycle.establishForRecord(admitted("user-app"), SPAN, async (bound) => {
      persisted.push(bound);
      return ok(undefined);
    });

    expect<unknown>(persisted).toEqual([recordOf("user-app")]);
    expect(world.established).toEqual([]);
    expect(world.deleted).toEqual([]);
  });

  test("a failed establishment persists nothing, is refused and released abandoned{hitl, establish}", async () => {
    const fault: EstablishmentFault = { kind: "reauthorization-required", reason: "refused" };
    const world = fakes({ establishFault: fault });
    let persists = 0;
    const result = await world.lifecycle.establishForRecord(admitted("user-delegated"), SPAN, async () => {
      persists += 1;
      return ok(undefined);
    });

    expect(result).toEqual(err({ kind: "refused", refusal: { kind: "delegation-not-established", reason: "refused" } }));
    expect(persists).toBe(0);
    expect(world.deleted).toEqual([runId("user-delegated")]);
    expect(world.released()).toEqual([{ kind: "establishment-abandoned", path: "hitl", step: "establish" }]);
    expect(world.at("warn").map(({ data }) => data)).toEqual([{ runId: runId("user-delegated"), fault }]);
  });

  test("a failed persist is persist-failed and releases abandoned{hitl, persist}", async () => {
    const world = fakes();
    const result = await world.lifecycle.establishForRecord(admitted("user-delegated"), SPAN, async () => err(STORE_DOWN));

    expect(result).toEqual(err({ kind: "persist-failed", error: STORE_DOWN }));
    expect(world.custody.size).toBe(0);
    expect(world.deleted).toEqual([runId("user-delegated")]);
    expect(world.released()).toEqual([{ kind: "establishment-abandoned", path: "hitl", step: "persist" }]);
  });

  test("a failed establishment whose release delete also fails is still refused: one error log for the release, one warn for the fault", async () => {
    const fault: EstablishmentFault = { kind: "reauthorization-required", reason: "refused" };
    const world = fakes({ establishFault: fault, deleteFails: true });
    let persists = 0;
    const result = await world.lifecycle.establishForRecord(admitted("user-delegated"), SPAN, async () => {
      persists += 1;
      return ok(undefined);
    });

    expect(result).toEqual(err({ kind: "refused", refusal: { kind: "delegation-not-established", reason: "refused" } }));
    expect(persists).toBe(0);
    expect(world.deleted).toEqual([runId("user-delegated")]);
    expect(world.at("error").map(({ data }) => data)).toEqual([
      { runId: runId("user-delegated"), cause: { kind: "establishment-abandoned", path: "hitl", step: "establish" }, error: "redis-unavailable" },
    ]);
    expect(world.at("warn").map(({ data }) => data)).toEqual([{ runId: runId("user-delegated"), fault }]);
  });

  test("a failed persist whose release delete also fails still answers persist-failed, with one error log for the release", async () => {
    const world = fakes({ deleteFails: true });
    const result = await world.lifecycle.establishForRecord(admitted("user-delegated"), SPAN, async () => err(STORE_DOWN));

    expect(result).toEqual(err({ kind: "persist-failed", error: STORE_DOWN }));
    expect(world.deleted).toEqual([runId("user-delegated")]);
    expect(world.custody.has(runId("user-delegated"))).toBe(true);
    expect(world.at("error").map(({ data }) => data)).toEqual([
      { runId: runId("user-delegated"), cause: { kind: "establishment-abandoned", path: "hitl", step: "persist" }, error: "redis-unavailable" },
    ]);
    expect(world.at("warn")).toEqual([]);
    expect(world.at("info")).toEqual([]);
  });

  test("a rejected persist releases abandoned{hitl, persist}; the rejection propagates", async () => {
    const world = fakes();
    const thrown = new Error("record write threw");
    const attempt = world.lifecycle.establishForRecord(admitted("user-delegated"), SPAN, async () => {
      throw thrown;
    });

    await expect(attempt).rejects.toBe(thrown);
    expect(world.custody.size).toBe(0);
    expect(world.released()).toEqual([{ kind: "establishment-abandoned", path: "hitl", step: "persist" }]);
  });
});

// ── withRecordedAuthority ────────────────────────────────────────────────────

describe("withRecordedAuthority", () => {
  test("an unchanged authority builds one handle over the recorded bound and answers the body; nothing established or released", async () => {
    const world = fakes();
    const bound = await delegatedRecord(world);
    const runs: AuthorizedRun[] = [];
    const result = await world.lifecycle.withRecordedAuthority(bound, [SITES, MAIL], async (run) => {
      runs.push(run);
      return "slice";
    });

    expect(result).toEqual(ok("slice"));
    expect<unknown>(world.handles.map((handle) => handle.bound)).toEqual([bound]);
    expect(firstOf(runs).kind === "brokered" ? firstOf(runs) : undefined).toEqual({
      kind: "brokered",
      authority: bound.authority,
      minting: firstOf(world.handles).minting,
    } as unknown as AuthorizedRun);
    expect(world.established).toHaveLength(1);
    expect(world.deleted).toEqual([]);
    expect(world.custody.has(bound.runId)).toBe(true);
  });

  test("a drifted authority is authority-changed before any handle or body", async () => {
    const world = fakes({ brokering: brokeringOver(DRIFTED_CATALOG) });
    const bound = await delegatedRecord(world);
    let bodies = 0;
    const result = await world.lifecycle.withRecordedAuthority(bound, [SITES], async () => {
      bodies += 1;
    });

    expect(result).toEqual(err({ kind: "authority-changed", changes: [{ capability: SITES.capability, change: "mode-changed" }] }));
    expect(bodies).toBe(0);
    expect(world.handles).toEqual([]);
  });

  test("the drift check reads the boot brokering state: on an unbrokered host an admitted capability is removed", async () => {
    const world = fakes({ brokering: { kind: "unbrokered" } });
    const result = await world.lifecycle.withRecordedAuthority(recordOf("agent"), [MAIL], async () => "never");

    expect(result).toEqual(err({ kind: "authority-changed", changes: [{ capability: MAIL.capability, change: "removed" }] }));
    expect(world.handles).toEqual([]);
  });

  test("an unbrokered record builds no handle and runs its body", async () => {
    const world = fakes({ brokering: { kind: "unbrokered" } });
    const runs: AuthorizedRun[] = [];
    const result = await world.lifecycle.withRecordedAuthority(recordOf("unbrokered"), [SITES], async (run) => {
      runs.push(run);
      return 7;
    });

    expect(result).toEqual(ok(7));
    expect(world.handles).toEqual([]);
    expect<unknown>(runs).toEqual([{ kind: "unbrokered", authority: decided.unbrokered }]);
  });

  test("a rejected slice body propagates its rejection; custody is not released and the record not deleted (endRun owns release)", async () => {
    const world = fakes();
    const bound = await delegatedRecord(world);
    const thrown = new Error("slice failed");

    await expect(
      world.lifecycle.withRecordedAuthority(bound, [SITES], async () => {
        throw thrown;
      }),
    ).rejects.toBe(thrown);

    expect(world.handles).toHaveLength(1);
    expect(world.deleted).toEqual([]);
    expect([...world.custody]).toEqual([[bound.runId, "held"]]);
    expect(world.released()).toEqual([]);
  });

  test("every slice builds its own handle", async () => {
    const world = fakes();
    const bound = recordOf("agent");
    await world.lifecycle.withRecordedAuthority(bound, [MAIL], async () => undefined);
    await world.lifecycle.withRecordedAuthority(bound, [MAIL], async () => undefined);

    expect(world.handles).toHaveLength(2);
    expect(world.handles[0]?.minting).not.toBe(world.handles[1]?.minting);
  });
});

// ── reauthorize ──────────────────────────────────────────────────────────────

describe("reauthorize", () => {
  test("Ok is the re-establishment of the recorded bound under the presented grant: fresh expiry, same deadline, nothing written", async () => {
    const world = fakes();
    const bound = await delegatedRecord(world);
    const result = await world.lifecycle.reauthorize(bound, grant);

    if (!result.ok) throw new Error("expected Ok");
    expect(world.reestablished).toEqual([{ bound, grant }]);
    const renewed = result.value.bound.authority.delegation;
    expect(renewed.runDeadlineMs).toBe(bound.authority.delegation.runDeadlineMs);
    expect(renewed.custodyExpiresAtMs).toBeGreaterThan(bound.authority.delegation.custodyExpiresAtMs);
    expect(renewed.custodyExpiresAtMs).toBeLessThanOrEqual(renewed.runDeadlineMs);
    expect([...world.custody]).toEqual([[bound.runId, "held"]]);
    expect(world.deleted).toEqual([]);
    expect(world.handles).toEqual([]);
    expect(world.logged.filter(({ level }) => level !== "info")).toEqual([]);
  });

  const faults: readonly [EstablishmentFault, string][] = [
    [{ kind: "reauthorization-required", reason: "refused" }, "refused"],
    [{ kind: "unreachable", hop: "custody-store", cause: { kind: "network" } }, "unreachable"],
    [{ kind: "window-closed" }, "window-closed"],
    [{ kind: "federation-rejected", reason: "issuer" }, "federation-rejected"],
  ];

  for (const [fault, reason] of faults) {
    test(`Err ${fault.kind}: refused ${reason}, logged at warn with the run id; custody as it was, never released`, async () => {
      const world = fakes({ reestablishFault: fault });
      const bound = await delegatedRecord(world);
      const result = await world.lifecycle.reauthorize(bound, grant);

      expect<unknown>(result).toEqual(err({ kind: "delegation-not-established", reason }));
      expect([...world.custody]).toEqual([[bound.runId, "held"]]);
      expect(world.deleted).toEqual([]);
      expect(world.at("warn").map(({ data }) => data)).toEqual([{ runId: bound.runId, fault }]);
    });
  }

  test("a re-establishment custody-defect is refused 500 and logged at error", async () => {
    const fault: EstablishmentFault = { kind: "custody-defect", fault: "undeclared" };
    const world = fakes({ reestablishFault: fault });
    const bound = await delegatedRecord(world);

    expect(await world.lifecycle.reauthorize(bound, grant)).toEqual(err({ kind: "delegation-not-established", reason: "defect" }));
    expect(world.at("error").map(({ data }) => data)).toEqual([{ runId: bound.runId, fault }]);
  });
});

// ── endRun ───────────────────────────────────────────────────────────────────

describe("endRun", () => {
  const endings: HitlRunEnding["outcome"][] = ["completed", "failed", "cancelled", "corrupt-checkpoint", "record-evicted", "processing-abandoned"];

  test.each(endings)("a run ended %s is released by hitl-ended{%s}", async (outcome) => {
    const world = fakes();
    const bound = await delegatedRecord(world);

    expect(await world.lifecycle.endRun(bound.runId, { outcome })).toEqual({ kind: "released" });
    expect(world.custody.size).toBe(0);
    expect(world.deleted).toEqual([bound.runId]);
    expect(world.released()).toEqual([{ kind: "hitl-ended", outcome }]);
  });

  test("release is unconditional and idempotent: each ending of a run without custody costs one delete", async () => {
    const world = fakes();
    const id: RunId = runId("never-held");

    expect(await world.lifecycle.endRun(id, { outcome: "failed" })).toEqual({ kind: "released" });
    expect(await world.lifecycle.endRun(id, { outcome: "failed" })).toEqual({ kind: "released" });
    expect(world.deleted).toEqual([id, id]);
  });

  test("a failing delete is release-failed with exactly one error log and never rejects", async () => {
    const world = fakes({ deleteFails: true });
    const bound = await delegatedRecord(world);
    const outcome = await world.lifecycle.endRun(bound.runId, { outcome: "record-evicted" });

    expect(outcome).toEqual({ kind: "release-failed", error: STORE_DOWN });
    expect(world.at("error")).toEqual([
      {
        level: "error",
        msg: expect.any(String),
        data: { runId: bound.runId, cause: { kind: "hitl-ended", outcome: "record-evicted" }, error: "redis-unavailable" },
      },
    ]);
    expect(world.at("info")).toEqual([]);
  });
});

// ── mintingAuthorityOf ───────────────────────────────────────────────────────

describe("mintingAuthorityOf", () => {
  const meter: ScopedLlmMeter = () => err({ kind: "unit-meter" } as never);

  test("a brokered run mints through its one handle, with the run's meter", async () => {
    const world = fakes();
    const { body, seen } = recordingBody();
    await world.lifecycle.withEstablishedAuthority(admitted("agent"), SPAN, body);
    const { minting } = firstOf(world.handles);
    const authority = mintingAuthorityOf(firstOf(seen).run, meter);

    expect(authority).toEqual({ broker: minting.broker, origin: minting.origin, meterLlm: meter });
    expect(authority?.broker).toBe(minting.broker);
  });

  test("an unbrokered run has no minting authority", async () => {
    const world = fakes();
    const { body, seen } = recordingBody();
    await world.lifecycle.withEstablishedAuthority(admitted("unbrokered"), SPAN, body);

    expect(mintingAuthorityOf(firstOf(seen).run, meter)).toBeUndefined();
  });
});
