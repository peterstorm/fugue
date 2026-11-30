/**
 * Tests for the run's custody cell (adapters/run-custody-cell.ts): the
 * stateless sequencer that performs, in order, exactly the effects the pure
 * redeem protocol (beginRedeem, decideRedeemStep) names, over the in-memory
 * custody store fake, the real AES-256-GCM custody cipher, and plain fakes of
 * the realm mint and the Entra agent authority.
 *
 * - the cell's effects and its answer are exactly the decision's, for every
 *   combination of store state and effect outcome (property)
 * - a grant presents the opened refresh credential through the agent identity
 *   for the gated audience and returns the access credential
 * - expired at begin: zero store reads, zero Entra calls
 * - a store read failure is unreachable{custody-store}
 * - unopenable custody logs runId and kid only
 * - a refused redeem revokes once, guarded on the bytes read; a later redeem
 *   fails refused with zero Entra calls; an aborted signal skips the revoke; a
 *   record replaced since the read stays; a failed revoke write is logged
 * - concurrent redeems read the same write-once record and the stored bytes
 *   never change
 * - never an app fallback, and no credential material in a log or a fault
 * - the opened and redeemed credentials travel only as effect parameters: no
 *   protocol step, outcome or log can carry one, the redeem cannot be called
 *   without the opened refresh credential, and the grant names no credential,
 *   so the cell's answer can only be the one the redeem returned. These are
 *   compile-time pins: this file is in the host typecheck (`tsc --noEmit`)
 */

import { describe, expect, expectTypeOf, it } from "bun:test";
import * as fc from "fast-check";
import { err, ok, runId as runIdOf, type Result } from "@fuguejs/framework";
import { createRunCustodyCell } from "../run-custody-cell.js";
import { createCustodyCipher } from "../custody-cipher.js";
import type { AgentClientId } from "../../domain/auth.js";
import type {
  AcquiredCredential,
  AcquisitionFault,
  AppAcquisitionFault,
  DelegatedGrantFault,
  EntraIdentityRef,
  ExpiresInSec,
  FederatedAssertion,
  GatedCapability,
  ResourceAudience,
  RunCustodyCell,
  TransientStatus,
} from "../../domain/capability-authority-contract.js";
import { admittedCapabilityOf, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { gateAdmitted } from "../../domain/capability-gate.js";
import {
  beginRedeem,
  custodyBindingOf,
  decideRedeemStep,
  openDelegationWindow,
  parseCustodySeconds,
  transitionCustody,
} from "../../domain/delegated-custody.js";
import type {
  CustodyBinding,
  CustodyCipher,
  CustodyLogEvent,
  DelegatedCustodyStore,
  HeldRead,
  RedeemAwaiting,
  RedeemOutcomeOf,
  RedeemResult,
  RedeemStep,
  RunCustodyCellDeps,
} from "../../domain/delegated-custody-contract.js";
import { durationOfMs, epochMsOf } from "../../domain/duration.js";
import { internalInvariantViolated, redisUnavailable } from "../../domain/host-error.js";
import { custodyKeyOf, establishmentOf, readCustody, revocationOf } from "../../domain/port/delegated-custody-store.js";
import { redactSecret, revealSecret } from "../../domain/redacted-secret.js";
import type {
  AdmittedCapability,
  BoundAuthority,
  CustodyKeyring,
  DelegatingAccess,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  EpochMs,
  RealmSubject,
  RedactedSecret,
  UserDelegatedAuthority,
} from "../../domain/run-authority-contract.js";
import type { TenantId } from "../../domain/tenant-id.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const T0 = 1_800_000_000_000;
const HOUR_MS = 3_600_000;
const TENANT = "tenant-a" as TenantId;
const AGENT = "agent-mail" as AgentClientId;

const REFRESH = "sentinel-refresh-credential-3f9a0c2e7b1d4a6c8e5f0b9d";
const ACCESS = "sentinel-access-credential-8c1e4b7a2d9f0e3c6a5b1d8f";
const ASSERTION = "sentinel-realm-assertion-5d2a9c0f7e1b4d3a6c8e2f0b";
const SENTINELS: readonly string[] = [REFRESH, ACCESS, ASSERTION];

const unwrap = <T, E>(r: Result<T, E>): T => {
  if (!r.ok) throw new Error(`fixture: expected Ok, got ${JSON.stringify(r.error)}`);
  return r.value;
};

const CAP = unwrap(parseCustodySeconds(3600, 604_800));

/** The run's bound authority as establishDelegation returns it: custody expires an hour after T0, the run a day after. */
const boundOf = (id = "run-0001"): BoundAuthority<UserDelegatedAuthority> =>
  ({
    runId: runIdOf(id),
    authority: {
      kind: "user-delegated",
      agentClientId: AGENT,
      initiator: {
        realmSub: "realm-user-1" as RealmSubject,
        entra: {
          oid: "00000000-0000-4000-8000-00000000a11c" as EntraObjectId,
          tid: "00000000-0000-4000-8000-0000000071d0" as EntraTenantId,
        },
      },
      access: { kind: "delegating" } as unknown as DelegatingAccess,
      delegation: openDelegationWindow(epochMsOf(T0), durationOfMs(24 * HOUR_MS), CAP),
    },
  }) as BoundAuthority<UserDelegatedAuthority>;

const EXPIRY = T0 + HOUR_MS;

const keyringOf = (kid: string): CustodyKeyring =>
  ({ active: kid, keys: new Map([[kid, crypto.getRandomValues(new Uint8Array(32))]]) }) as unknown as CustodyKeyring;

const IDENTITY = {
  model: "app-registration",
  tenant: "00000000-0000-4000-8000-0000000071d0" as EntraTenantId,
  identity: "11111111-1111-4111-8111-111111111111" as EntraClientId,
} as EntraIdentityRef;

/** A delegated capability gated the way the mint path gates one. */
const gatedOf = (name: string): GatedCapability => {
  const catalog = unwrap(parseCapabilityCatalog({ [name]: { authority: "delegated", resource: "graph" } }));
  const scope = catalog.get(name);
  if (scope === undefined) throw new Error(`fixture: '${name}' is not a catalog name`);
  const decision = gateAdmitted(admittedCapabilityOf(scope), new Set([name]), "org.crm4.dynamics.com");
  if (decision.kind !== "gated") throw new Error(`fixture: '${name}' did not gate`);
  return decision.gated;
};

const MAIL_READ = gatedOf("msgraph:mail.read");

const assertionFor = (capability: AdmittedCapability): FederatedAssertion =>
  ({ token: redactSecret(ASSERTION), capability }) as FederatedAssertion;

const credentialOf = (token: string): AcquiredCredential =>
  ({ accessToken: redactSecret(token), expiresInSec: 3600 as ExpiresInSec }) as AcquiredCredential;

const REFUSED: DelegatedGrantFault = { kind: "reauthorization-required", reason: "refused" };
const ENTRA_UNREACHABLE: DelegatedGrantFault = { kind: "unreachable", hop: "entra", cause: { kind: "status", status: 503 as TransientStatus } };
const FEDERATION_REJECTED: DelegatedGrantFault = { kind: "federation-rejected", reason: "audience" };
const REALM_UNREACHABLE: AppAcquisitionFault = { kind: "unreachable", hop: "realm", cause: { kind: "timeout" } };
const GRANT_MISSING: AppAcquisitionFault = { kind: "grant-missing", grants: [{ kind: "entra-exchange" }] };

const reauthorizationRequired = (reason: "refused" | "custody-expired" | "custody-absent"): AcquisitionFault => ({
  kind: "reauthorization-required",
  reason,
});

// ── The custody store ────────────────────────────────────────────────────────

type CustodyStoreFake = DelegatedCustodyStore & {
  /** Every live record's stored bytes by key. */
  readonly atRest: () => ReadonlyMap<string, string>;
};

/**
 * An in-memory DelegatedCustodyStore over the port's shared half (key, bytes,
 * read and writes from domain/port/delegated-custody-store.ts, the functions
 * the Redis store and the src/__tests__ fixture use); the adapters' import
 * boundary keeps that fixture out of reach. Ciphertext only; expiry judged by
 * `now`, as Redis judges by its server clock.
 */
const createCustodyStoreFake = (now: () => EpochMs): CustodyStoreFake => {
  const entries = new Map<string, { readonly value: string; readonly expiresAtMs: number }>();
  const liveValue = (key: string): string | undefined => {
    const entry = entries.get(key);
    if (entry !== undefined && now() < entry.expiresAtMs) return entry.value;
    entries.delete(key);
    return undefined;
  };
  return {
    put: async (held, nowMs) => {
      const write = establishmentOf(TENANT, held, nowMs);
      if (!write.ok) return write;
      if (liveValue(write.value.key) !== undefined) return err(internalInvariantViolated("custody already established", {}));
      entries.set(write.value.key, { value: write.value.value, expiresAtMs: now() + write.value.expiresInSec * 1000 });
      return ok(undefined);
    },
    revoke: async (read, nowMs) => {
      const write = revocationOf(TENANT, read, nowMs);
      if (!write.ok) return ok(write.error);
      if (liveValue(write.value.key) !== write.value.expected) return ok("not-current");
      entries.set(write.value.key, { value: write.value.value, expiresAtMs: now() + write.value.expiresInMs });
      return ok("revoked");
    },
    get: async (binding) => readCustody(binding, liveValue(custodyKeyOf(TENANT, binding.runId))),
    delete: async (runId) => {
      entries.delete(custodyKeyOf(TENANT, runId));
      return ok(undefined);
    },
    atRest: () =>
      new Map(
        [...entries.keys()].flatMap((key) => {
          const value = liveValue(key);
          return value === undefined ? [] : [[key, value] as const];
        }),
      ),
  };
};

// ── The world: every effect the cell performs, recorded in order ─────────────

type Effect = "get" | "open" | "mint" | "redeem" | "revoke";

type LogLine = { readonly level: "info" | "warn" | "error"; readonly msg: string; readonly data: Record<string, unknown> | undefined };

type RedeemCall = {
  readonly identity: EntraIdentityRef;
  readonly assertion: FederatedAssertion;
  readonly refresh: string;
  readonly resource: ResourceAudience;
};

type WorldOptions = {
  /** The custody record the store holds before the redeem. */
  readonly stored?: "absent" | "held" | "revoked";
  readonly getFails?: boolean;
  readonly revokeFails?: boolean;
  /** The cell's keyring: another kid than the one the record was sealed under is a dropped kid. */
  readonly cellKid?: string;
  readonly mint?: (capability: AdmittedCapability) => Result<FederatedAssertion, AppAcquisitionFault>;
  readonly redeem?: () => Result<AcquiredCredential, DelegatedGrantFault>;
  /** Runs right after a store read returns, before the cell's next effect. */
  readonly afterRead?: () => Promise<void>;
};

type World = {
  readonly bound: BoundAuthority<UserDelegatedAuthority>;
  readonly binding: CustodyBinding;
  readonly store: CustodyStoreFake;
  readonly deps: RunCustodyCellDeps;
  readonly clock: { now: number };
  readonly effects: Effect[];
  readonly reads: CustodyBinding[];
  readonly mintCalls: { readonly agent: AgentClientId; readonly capability: AdmittedCapability }[];
  readonly redeemCalls: RedeemCall[];
  readonly revokeCalls: { readonly read: HeldRead; readonly nowMs: EpochMs }[];
  readonly appCalls: string[];
  /** The abort signal each realm mint and Entra redeem was handed, in call order. */
  readonly signals: { readonly effect: "mint" | "redeem"; readonly signal: AbortSignal }[];
  readonly logs: LogLine[];
  /** Seals `refresh` under the run's binding and replaces the record with it, as a committed re-authorization does. */
  readonly reestablish: (refresh: string) => Promise<void>;
};

const createWorld = async (options: WorldOptions = {}): Promise<World> => {
  const clock = { now: T0 };
  const now = (): EpochMs => epochMsOf(clock.now);
  const bound = boundOf();
  const binding = custodyBindingOf(bound);
  const store = createCustodyStoreFake(now);
  const sealing = createCustodyCipher(keyringOf("k1"));

  const putSealed = async (refresh: string): Promise<void> => {
    const sealed = await sealing.seal(binding, redactSecret(refresh));
    const held = unwrap(transitionCustody({ kind: "absent" }, { kind: "establish", sealed, nowMs: now(), cap: CAP }));
    unwrap(await store.put(held, now()));
  };

  const stored = options.stored ?? "held";
  if (stored !== "absent") await putSealed(REFRESH);
  if (stored === "revoked") {
    const read = unwrap(await store.get(binding));
    if (read.kind !== "held") throw new Error("fixture: expected a held record");
    expect(unwrap(await store.revoke(read, now()))).toBe("revoked");
  }

  const opening = options.cellKid === undefined ? sealing : createCustodyCipher(keyringOf(options.cellKid));
  const effects: Effect[] = [];
  const reads: CustodyBinding[] = [];
  const mintCalls: World["mintCalls"] = [];
  const redeemCalls: RedeemCall[] = [];
  const revokeCalls: World["revokeCalls"] = [];
  const appCalls: string[] = [];
  const signals: World["signals"] = [];
  const logs: LogLine[] = [];
  const line = (level: LogLine["level"]) => (msg: string, data?: Record<string, unknown>) => {
    logs.push({ level, msg, data });
  };

  const deps: RunCustodyCellDeps = {
    custody: {
      get: async (b) => {
        effects.push("get");
        reads.push(b);
        const read = options.getFails ? err(redisUnavailable("custody get")) : await store.get(b);
        await options.afterRead?.();
        return read;
      },
      revoke: async (read, nowMs) => {
        effects.push("revoke");
        revokeCalls.push({ read, nowMs });
        return options.revokeFails ? err(redisUnavailable("custody revoke")) : store.revoke(read, nowMs);
      },
    },
    cipher: {
      seal: opening.seal,
      open: async (b, sealed) => {
        effects.push("open");
        return opening.open(b, sealed);
      },
    },
    mint: {
      mintFederationAssertion: async (agent, capability, signal) => {
        effects.push("mint");
        mintCalls.push({ agent, capability });
        signals.push({ effect: "mint", signal });
        return (options.mint ?? ((c) => ok(assertionFor(c))))(capability);
      },
    },
    entra: {
      acquireApp: async () => {
        appCalls.push("acquireApp");
        return err(ENTRA_UNREACHABLE as AppAcquisitionFault);
      },
      establishDelegation: async () => {
        appCalls.push("establishDelegation");
        return err(ENTRA_UNREACHABLE);
      },
      redeemDelegation: async (identity, assertion, refresh, resource, signal) => {
        effects.push("redeem");
        redeemCalls.push({ identity, assertion, refresh: revealSecret(refresh), resource });
        signals.push({ effect: "redeem", signal });
        return (options.redeem ?? (() => ok(credentialOf(ACCESS))))();
      },
    },
    logger: { info: line("info"), warn: line("warn"), error: line("error") },
    now,
  };

  const reestablish = async (refresh: string): Promise<void> => {
    unwrap(await store.delete(binding.runId));
    await putSealed(refresh);
  };

  return { bound, binding, store, deps, clock, effects, reads, mintCalls, redeemCalls, revokeCalls, appCalls, signals, logs, reestablish };
};

const live = (): AbortSignal => new AbortController().signal;
const aborted = (): AbortSignal => {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
};

const redeemOnce = async (world: World, signal: AbortSignal = live()) =>
  createRunCustodyCell(world.deps, world.bound).redeem({ identity: IDENTITY, gated: MAIL_READ }, signal);

const accessOf = (result: Result<AcquiredCredential, AcquisitionFault>): string => revealSecret(unwrap(result).accessToken);

/** No credential material in any log line or fault the redeem produced (FR-022). */
const expectNoCredentialMaterial = (world: World, result: Result<AcquiredCredential, AcquisitionFault>): void => {
  const rendered = [JSON.stringify(world.logs), result.ok ? "" : JSON.stringify(result.error)].join("\n");
  for (const sentinel of SENTINELS) expect(rendered).not.toContain(sentinel);
};

// ── The decision as an oracle ────────────────────────────────────────────────

type Scenario = {
  readonly stored: "absent" | "held" | "revoked";
  readonly getFails: boolean;
  readonly opens: boolean;
  readonly mint: AppAcquisitionFault | undefined;
  readonly redeem: DelegatedGrantFault | undefined;
  readonly revokeFails: boolean;
  readonly aborted: boolean;
};

type Expected = { readonly effects: readonly Effect[]; readonly finish: Extract<RedeemStep, { kind: "finish" }> };

/** The effects one performed progress costs, as the scenario answers it. */
const effectsOf = (awaiting: RedeemAwaiting, scenario: Scenario): readonly Effect[] => {
  switch (awaiting.progress.kind) {
    case "read":
      return ["get"];
    case "open":
      return ["open"];
    case "redeem":
      return scenario.mint === undefined ? ["mint", "redeem"] : ["mint"];
    case "revoke":
      return scenario.aborted ? [] : ["revoke"];
    default: {
      const unreachable: never = awaiting.progress;
      return unreachable;
    }
  }
};

/** Walks beginRedeem and decideRedeemStep with the outcomes the scenario gives each progress. */
const expectedOf = (scenario: Scenario, read: Awaited<ReturnType<CustodyStoreFake["get"]>>, binding: CustodyBinding): Expected => {
  const outcomeOf = (step: Extract<RedeemStep, { kind: "perform" }>): RedeemAwaiting["outcome"] => {
    switch (step.progress.kind) {
      case "read":
        return scenario.getFails ? { kind: "store-failed", cause: { kind: "network" } } : unwrap(read);
      case "open":
        return { kind: scenario.opens ? "opened" : "unopenable" };
      case "redeem": {
        const fault = scenario.mint ?? scenario.redeem;
        return fault === undefined ? { kind: "redeemed" } : { kind: "redeem-failed", fault };
      }
      case "revoke":
        if (scenario.aborted) return { kind: "skipped-aborted" };
        return scenario.revokeFails ? { kind: "store-failed", error: "redis-unavailable" } : { kind: "revoked" };
      default: {
        const unreachable: never = step.progress;
        return unreachable;
      }
    }
  };
  const walk = (step: RedeemStep, effects: readonly Effect[]): Expected => {
    if (step.kind === "finish") return { effects, finish: step };
    const awaiting = { context: step.context, progress: step.progress, outcome: outcomeOf(step) } as RedeemAwaiting;
    return walk(decideRedeemStep(awaiting), [...effects, ...effectsOf(awaiting, scenario)]);
  };
  return walk(beginRedeem({ binding, nowMs: epochMsOf(T0) }), []);
};

const grantFaultArb: fc.Arbitrary<DelegatedGrantFault | undefined> = fc.constantFrom(
  undefined,
  REFUSED,
  ENTRA_UNREACHABLE,
  FEDERATION_REJECTED,
);
const mintFaultArb: fc.Arbitrary<AppAcquisitionFault | undefined> = fc.oneof(
  { weight: 3, arbitrary: fc.constant(undefined) },
  { weight: 1, arbitrary: fc.constantFrom<AppAcquisitionFault>(REALM_UNREACHABLE, GRANT_MISSING) },
);
const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  stored: fc.constantFrom("absent", "held", "revoked"),
  getFails: fc.boolean(),
  opens: fc.boolean(),
  mint: mintFaultArb,
  redeem: grantFaultArb,
  revokeFails: fc.boolean(),
  aborted: fc.boolean(),
});

const logEventLines = (log: readonly CustodyLogEvent[]): readonly { readonly msg: string; readonly data: Record<string, unknown> }[] =>
  log.map(({ kind, ...data }) => ({ msg: kind, data }));

// ── The cell performs exactly the decision's effects ─────────────────────────

describe("run custody cell: exactly decideRedeemStep's effects, in order", () => {
  it("for every store state and effect outcome, the effects, the answer and the custody log are the decision's", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        const world = await createWorld({
          stored: scenario.stored,
          getFails: scenario.getFails,
          revokeFails: scenario.revokeFails,
          ...(scenario.opens ? {} : { cellKid: "k-dropped" }),
          mint: (c) => (scenario.mint === undefined ? ok(assertionFor(c)) : err(scenario.mint)),
          redeem: () => (scenario.redeem === undefined ? ok(credentialOf(ACCESS)) : err(scenario.redeem)),
        });
        const expected = expectedOf(scenario, await world.store.get(world.binding), world.binding);

        const result = await redeemOnce(world, scenario.aborted ? aborted() : live());

        expect(world.effects).toEqual([...expected.effects]);
        const { result: finished, log } = expected.finish;
        if (finished.kind === "grant") expect(accessOf(result)).toBe(ACCESS);
        else expect(result).toEqual(err(finished.fault));
        expect(world.logs.filter((l) => l.msg.startsWith("custody-") && l.msg !== "custody-read-failed").map(({ msg, data }) => ({ msg, data }))).toEqual([
          ...logEventLines(log),
        ]);
        expect(world.appCalls).toEqual([]);
        expectNoCredentialMaterial(world, result);
      }),
      { numRuns: 150 },
    );
  });
});

// ── The outcome table through the cell ───────────────────────────────────────

describe("run custody cell: a held record redeemed", () => {
  it("presents the opened refresh credential through the agent identity for the gated audience and returns the access credential", async () => {
    const world = await createWorld();
    const before = world.store.atRest();

    const result = await redeemOnce(world);

    expect(accessOf(result)).toBe(ACCESS);
    expect(world.effects).toEqual(["get", "open", "mint", "redeem"]);
    expect(world.reads).toEqual([world.binding]);
    expect(world.mintCalls).toEqual([{ agent: AGENT, capability: MAIL_READ.capability }]);
    expect(world.redeemCalls).toHaveLength(1);
    const [call] = world.redeemCalls;
    expect(call?.identity).toBe(IDENTITY);
    expect(call?.refresh).toBe(REFRESH);
    expect(call?.resource).toBe(MAIL_READ.audience);
    expect(call && revealSecret(call.assertion.token)).toBe(ASSERTION);
    expect(world.store.atRest()).toEqual(before);
    expect(world.appCalls).toEqual([]);
    expect(world.logs).toEqual([]);
  });

  it("hands the redeem's own abort signal to the realm mint and to Entra", async () => {
    const world = await createWorld();
    const signal = live();
    await redeemOnce(world, signal);
    expect(world.signals.map((s) => s.effect)).toEqual(["mint", "redeem"]);
    expect(world.signals.every((s) => s.signal === signal)).toBe(true);
  });

  it("reads under the run's own binding: custodyBindingOf(bound)", async () => {
    const world = await createWorld();
    await redeemOnce(world);
    expect(world.reads).toEqual([custodyBindingOf(world.bound)]);
  });
});

describe("run custody cell: no credential can be redeemed", () => {
  it("at or past the binding expiry: custody-expired with zero store reads and zero Entra calls", async () => {
    for (const at of [EXPIRY, EXPIRY + 1, EXPIRY + 24 * HOUR_MS]) {
      const world = await createWorld();
      world.clock.now = at;
      expect(await redeemOnce(world)).toEqual(err(reauthorizationRequired("custody-expired")));
      expect(world.effects).toEqual([]);
    }
  });

  it("one ms before the binding expiry the record is still read", async () => {
    const world = await createWorld();
    world.clock.now = EXPIRY - 1;
    expect(accessOf(await redeemOnce(world))).toBe(ACCESS);
    expect(world.effects[0]).toBe("get");
  });

  it("absent custody: custody-absent after the one read, zero Entra calls", async () => {
    const world = await createWorld({ stored: "absent" });
    expect(await redeemOnce(world)).toEqual(err(reauthorizationRequired("custody-absent")));
    expect(world.effects).toEqual(["get"]);
  });

  it("revoked custody: refused after the one read, zero Entra calls", async () => {
    const world = await createWorld({ stored: "revoked" });
    expect(await redeemOnce(world)).toEqual(err(reauthorizationRequired("refused")));
    expect(world.effects).toEqual(["get"]);
    expect(world.redeemCalls).toEqual([]);
  });

  it("a failed store read: unreachable{custody-store}, logged with run id and error kind only", async () => {
    const world = await createWorld({ getFails: true });
    expect(await redeemOnce(world)).toEqual(
      err({ kind: "unreachable", hop: "custody-store", cause: { kind: "network" } } satisfies AcquisitionFault),
    );
    expect(world.effects).toEqual(["get"]);
    expect(world.logs).toEqual([{ level: "warn", msg: "custody-read-failed", data: { runId: world.binding.runId, error: "redis-unavailable" } }]);
  });

  it("unopenable custody (its kid dropped from the keyring): custody-absent, logged with run id and kid only", async () => {
    const world = await createWorld({ cellKid: "k2" });
    const result = await redeemOnce(world);
    expect(result).toEqual(err(reauthorizationRequired("custody-absent")));
    expect(world.effects).toEqual(["get", "open"]);
    expect(world.logs).toEqual([{ level: "warn", msg: "custody-unopenable", data: { runId: world.binding.runId, kid: "k1" } }]);
    expectNoCredentialMaterial(world, result);
  });
});

describe("run custody cell: Entra's answer is never replaced by app authority", () => {
  for (const fault of [ENTRA_UNREACHABLE, FEDERATION_REJECTED]) {
    it(`a redeem failing ${fault.kind} answers that fault, with no revoke and no app call`, async () => {
      const world = await createWorld({ redeem: () => err(fault) });
      const before = world.store.atRest();
      expect(await redeemOnce(world)).toEqual(err(fault));
      expect(world.effects).toEqual(["get", "open", "mint", "redeem"]);
      expect(world.appCalls).toEqual([]);
      expect(world.store.atRest()).toEqual(before);
    });
  }

  for (const fault of [REALM_UNREACHABLE, GRANT_MISSING]) {
    it(`a realm mint failing ${fault.kind} answers that fault with zero Entra calls`, async () => {
      const world = await createWorld({ mint: () => err(fault) });
      expect(await redeemOnce(world)).toEqual(err(fault));
      expect(world.effects).toEqual(["get", "open", "mint"]);
      expect(world.redeemCalls).toEqual([]);
      expect(world.appCalls).toEqual([]);
    });
  }
});

describe("run custody cell: Entra refuses the refresh", () => {
  it("revokes once, guarded on the bytes read; a later redeem fails refused with zero Entra calls", async () => {
    const world = await createWorld({ redeem: () => err(REFUSED) });
    const atRest = [...world.store.atRest().values()];

    expect(await redeemOnce(world)).toEqual(err(reauthorizationRequired("refused")));
    expect(world.effects).toEqual(["get", "open", "mint", "redeem", "revoke"]);
    expect(world.revokeCalls).toHaveLength(1);
    expect(world.revokeCalls[0]?.read.version.raw).toBe(atRest[0]);
    expect(world.revokeCalls[0]?.read.binding).toEqual(world.binding);
    expect(world.revokeCalls[0]?.nowMs).toBe(epochMsOf(T0));
    expect(unwrap(await world.store.get(world.binding))).toEqual({ kind: "revoked", reason: "refused" });

    world.effects.length = 0;
    expect(await redeemOnce(world)).toEqual(err(reauthorizationRequired("refused")));
    expect(world.effects).toEqual(["get"]);
    expect(world.redeemCalls).toHaveLength(1);
    expect(world.mintCalls).toHaveLength(1);
    expect(world.revokeCalls).toHaveLength(1);
    expect(world.appCalls).toEqual([]);
  });

  it("an aborted signal skips the revoke: the record stays held", async () => {
    const world = await createWorld({ redeem: () => err(REFUSED) });
    const before = world.store.atRest();
    expect(await redeemOnce(world, aborted())).toEqual(err(reauthorizationRequired("refused")));
    expect(world.effects).toEqual(["get", "open", "mint", "redeem"]);
    expect(world.store.atRest()).toEqual(before);
  });

  it("a record a re-authorization replaced since the read stays: the revoke is not-current", async () => {
    const holder: { world?: World } = {};
    const world = await createWorld({
      redeem: () => err(REFUSED),
      afterRead: async () => holder.world?.reestablish("sentinel-reauthorized-refresh-credential"),
    });
    holder.world = world;

    expect(await redeemOnce(world)).toEqual(err(reauthorizationRequired("refused")));
    expect(world.effects).toEqual(["get", "open", "mint", "redeem", "revoke"]);
    const replaced = unwrap(await world.store.get(world.binding));
    expect(replaced.kind).toBe("held");
    expect(world.logs).toEqual([]);
  });

  it("a failed revoke write still answers refused, logged with run id and error kind only", async () => {
    const world = await createWorld({ redeem: () => err(REFUSED), revokeFails: true });
    const result = await redeemOnce(world);
    expect(result).toEqual(err(reauthorizationRequired("refused")));
    expect(world.logs).toEqual([
      { level: "error", msg: "custody-revocation-write-failed", data: { runId: world.binding.runId, error: "redis-unavailable" } },
    ]);
    expectNoCredentialMaterial(world, result);
  });
});

describe("run custody cell: concurrent redeems", () => {
  it("read the same write-once record, present the same refresh credential, and never change the stored bytes", async () => {
    const world = await createWorld();
    const before = world.store.atRest();
    const cell = createRunCustodyCell(world.deps, world.bound);

    const results = await Promise.all(
      [MAIL_READ, gatedOf("msgraph:mail.send"), MAIL_READ, gatedOf("msgraph:sites.read")].map((gated) =>
        cell.redeem({ identity: IDENTITY, gated }, live()),
      ),
    );

    expect(results.map(accessOf)).toEqual([ACCESS, ACCESS, ACCESS, ACCESS]);
    expect(world.reads).toHaveLength(4);
    expect(world.redeemCalls.map((c) => c.refresh)).toEqual([REFRESH, REFRESH, REFRESH, REFRESH]);
    expect(world.revokeCalls).toEqual([]);
    expect(world.store.atRest()).toEqual(before);
  });
});

// ── The credentials are typed into the effects that use them ─────────────────

type Primitive = string | number | bigint | boolean | symbol | null | undefined;

/**
 * Whether a C is reachable through T's properties, per union member. The walk
 * stops at primitives (a branded string included) and functions; past 16
 * levels it answers `true`, so a type too deep to search fails a "carries
 * none" pin rather than passing it.
 */
type Reaches<T, C, Depth extends readonly unknown[] = []> = Depth["length"] extends 16
  ? true
  : [T] extends [never]
    ? false
    : T extends C
      ? true
      : T extends Primitive
        ? false
        : T extends (...args: never[]) => unknown
          ? false
          : T extends readonly (infer E)[]
            ? Reaches<E, C, [...Depth, unknown]>
            : { [K in keyof T]-?: Reaches<T[K], C, [...Depth, unknown]> }[keyof T];

/** Whether any member of T reaches a C. */
type Carries<T, C> = true extends Reaches<T, C> ? true : false;

type RedeemDelegation = RunCustodyCellDeps["entra"]["redeemDelegation"];

describe("run custody cell: a credential travels only into the effect that uses it", () => {
  // The guarantee is a type: the protocol's steps, outcomes and logs have no
  // place for a credential, so the cell cannot carry one from step to step and
  // check it at runtime. The opened refresh credential reaches the redeem only
  // as the redeem's own parameter, and the access credential the cell answers
  // with can only be the one the redeem returned. bun runs these as no-ops;
  // `tsc --noEmit` over this file is what fails when one stops holding.

  it("Reaches finds a credential where one is (the pins below are not vacuous)", () => {
    expectTypeOf<Carries<AcquiredCredential, RedactedSecret>>().toEqualTypeOf<true>();
    expectTypeOf<Carries<{ readonly a: readonly { readonly b: RedactedSecret }[] }, RedactedSecret>>().toEqualTypeOf<true>();
    expectTypeOf<Carries<Awaited<ReturnType<CustodyCipher["open"]>>, RedactedSecret>>().toEqualTypeOf<true>();
    expectTypeOf<Carries<Awaited<ReturnType<RedeemDelegation>>, AcquiredCredential>>().toEqualTypeOf<true>();
    expectTypeOf<Carries<{ readonly kind: "grant" }, RedactedSecret>>().toEqualTypeOf<false>();
  });

  it("no protocol step, performed outcome or custody log can carry the opened or the redeemed credential", () => {
    expectTypeOf<Carries<RedeemStep, RedactedSecret>>().toEqualTypeOf<false>();
    expectTypeOf<Carries<RedeemStep, AcquiredCredential>>().toEqualTypeOf<false>();
    expectTypeOf<Carries<RedeemAwaiting, RedactedSecret>>().toEqualTypeOf<false>();
    expectTypeOf<Carries<RedeemAwaiting, AcquiredCredential>>().toEqualTypeOf<false>();

    // @ts-expect-error — the open's outcome has no place for the credential it opened.
    const openedWithCredential: RedeemOutcomeOf["open"] = { kind: "opened", refresh: redactSecret(REFRESH) };
    // @ts-expect-error — nor the redeem's outcome for the credential it was granted.
    const redeemedWithCredential: RedeemOutcomeOf["redeem"] = { kind: "redeemed", credential: credentialOf(ACCESS) };
    expect([openedWithCredential, redeemedWithCredential]).toHaveLength(2);
  });

  it("the redeem cannot be written without the opened refresh credential", () => {
    expectTypeOf<Parameters<RedeemDelegation>[2]>().toEqualTypeOf<RedactedSecret>();
    // The record the read returned is sealed: it is not the credential the open yields.
    expectTypeOf<HeldRead["sealed"]>().not.toExtend<RedactedSecret>();
    expectTypeOf<string>().not.toExtend<RedactedSecret>();

    const assertion = assertionFor(MAIL_READ.capability);
    const signal = live();
    expectTypeOf<RedeemDelegation>().toBeCallableWith(IDENTITY, assertion, redactSecret(REFRESH), MAIL_READ.audience, signal);
    // @ts-expect-error — no refresh credential at all.
    expectTypeOf<RedeemDelegation>().toBeCallableWith(IDENTITY, assertion, MAIL_READ.audience, signal);
    // @ts-expect-error — the plaintext as a bare string, outside its RedactedSecret.
    expectTypeOf<RedeemDelegation>().toBeCallableWith(IDENTITY, assertion, REFRESH, MAIL_READ.audience, signal);
  });

  it("the grant names no credential, so the cell's answer is the one the redeem returned", () => {
    expectTypeOf<Extract<RedeemResult, { readonly kind: "grant" }>>().toEqualTypeOf<{ readonly kind: "grant" }>();
    expectTypeOf(createRunCustodyCell).returns.toEqualTypeOf<RunCustodyCell>();
    expectTypeOf<RunCustodyCell["redeem"]>().returns.resolves.toEqualTypeOf<Result<AcquiredCredential, AcquisitionFault>>();
    // The only builder of the answer's credential the cell holds is the redeem's own result.
    expectTypeOf<Awaited<ReturnType<RedeemDelegation>>>().toExtend<Result<AcquiredCredential, AcquisitionFault>>();

    // @ts-expect-error — a grant that carried its own credential would let the cell answer without the redeem's.
    const grantWithCredential: RedeemResult = { kind: "grant", credential: credentialOf(ACCESS) };
    expect(grantWithCredential.kind).toBe("grant");
  });
});
