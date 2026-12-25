/**
 * CT-1's brands have one minter each (#73, group A), pinned at compile time
 * and checked at run time.
 *
 *   - CapabilityCatalog: parseCapabilityCatalog and overrideAuthority end in the
 *     one module-private catalogOf, so both answer the same frozen catalog.
 *   - AdmittedCapability: admittedCapabilityFrom is the only builder; admission
 *     (admittedCapabilityOf) and the run-store wire both go through it, and it
 *     takes only a CapabilityName.
 *   - BoundAuthority: each binder takes its own source's proof of the pairing;
 *     the record binder (and delegatedBoundOf) takes a RecordedRun, which only
 *     a run store's parse mints (RecordedRun's doc), never a structural
 *     literal of a record's fields, and the admission binders take an
 *     AdmittedRun of the right plan. Neither window binder takes a
 *     DelegationWindow: each derives its own, so no other run's window binds.
 *   - AdmittedRun / BoundAuthority are distributive, so a match narrows the
 *     branded value itself with no cast.
 *   - KeycloakLeg: unwired states each of its two keys absent or set, at
 *     least one absent, so no key is named twice or named while set.
 *
 * The `@ts-expect-error` pins sit in never-called functions: this file is in
 * the host typecheck, so a pin that starts compiling fails the build.
 */

import { describe, expect, it } from "bun:test";
import { dagId, nodeId, runId } from "@fuguejs/framework";
import { isMatching, match, P } from "ts-pattern";
import { markTeam, parseAgentClientId } from "../auth.js";
import { boundFromAdmission, boundFromEstablishment, boundFromRecord, boundFromRenewal } from "../bound-authority.js";
import {
  CAPABILITY_CATALOG,
  admittedCapabilityFrom,
  admittedCapabilityOf,
  overrideAuthority,
  parseCapabilityCatalog,
  parseCapabilityName,
  resourceOf,
  type CapabilityName,
} from "../capability-catalog.js";
import { durationOfSeconds, epochMsOf } from "../duration.js";
import { accessOf } from "../run-access.js";
import { bindAdmission, delegatedBoundOf } from "../run-authority.js";
import { parseRunAuthority, serializeRunAuthority } from "../run-authority-wire.js";
import type {
  AdmittedCapability,
  AdmittedRun,
  BoundAuthority,
  CapabilityScope,
  DecidedPlan,
  DelegationWindow,
  KeycloakLeg,
  PendingPlan,
  RecordedRun,
  RunAuthority,
  RunAuthorityPlan,
  UserDelegatedAuthority,
} from "../run-authority-contract.js";
import { unwrap } from "./fixtures.js";
import { admittedWith, boundAs, expectDelegatedBound, recordedAs, UNBROKERED_AUTHORITY } from "./fixtures/admitted-run.js";
import { parseCustodySeconds } from "./fixtures/custody-seconds.js";

const CATALOG = unwrap(parseCapabilityCatalog(CAPABILITY_CATALOG));
const scopeOf = (name: string): CapabilityScope => {
  const scope = CATALOG.get(name);
  if (scope === undefined) throw new Error(`fixture: ${name} is not catalogued`);
  return scope;
};

const RUN = runId("brand-run");
const AGENT = unwrap(parseAgentClientId("agent-a"));
const REGISTERED = { id: dagId("brand-dag"), team: markTeam("brand-team") };
/** Establishment's inputs: its clock read, the run's span and the leg's custody cap. */
const NOW = epochMsOf(1_900_000_000_000);
const SPAN = durationOfSeconds(600);
const MAX = unwrap(parseCustodySeconds(300, 3600));

// ── CapabilityCatalog: one minter ────────────────────────────────────────────

describe("CapabilityCatalog: parseCapabilityCatalog and overrideAuthority mint through one catalogOf (#73)", () => {
  it("both answer a frozen catalog keyed by each scope's own name, which no holder can change", () => {
    const overridden = unwrap(overrideAuthority(CATALOG, { "msgraph:mail.send": { authority: "delegated", permissions: ["Mail.Send"] } }));
    for (const catalog of [CATALOG, overridden]) {
      expect(Object.isFrozen(catalog)).toBe(true);
      expect(Object.getPrototypeOf(catalog)).toBe(Object.getPrototypeOf(CATALOG));
      for (const [name, scope] of catalog) expect<string>(scope.name).toBe(name);
      expect(() => (catalog as unknown as Map<string, CapabilityScope>).set("x:y", scopeOf("dynamics:read"))).toThrow();
      expect(() => (catalog as unknown as Map<string, CapabilityScope>).delete("dynamics:read")).toThrow();
    }
  });
});

// ── AdmittedCapability: one builder ──────────────────────────────────────────

describe("AdmittedCapability: admittedCapabilityFrom is the only builder (#73)", () => {
  it("admission's admittedCapabilityOf and the run-store wire build the same frozen value", () => {
    const scope = scopeOf("msgraph:mail.send");
    const admitted = admittedCapabilityOf(scope);
    expect(admitted).toEqual(admittedCapabilityFrom(unwrap(parseCapabilityName("msgraph:mail.send")), resourceOf(scope)));
    expect(Object.isFrozen(admitted)).toBe(true);

    const access = accessOf([{ nodeId: nodeId("n"), scope }]);
    if (access.kind !== "app") throw new Error("fixture: an app-mode scope admits app access");
    const authority: RunAuthority = { kind: "agent", agentClientId: AGENT, access };
    const restored = unwrap(parseRunAuthority(JSON.parse(JSON.stringify(serializeRunAuthority(authority)))));
    if (restored.kind !== "agent" || restored.access.kind !== "app") throw new Error("fixture: an agent's app access round-trips");
    const wired = restored.access.app.get("msgraph:mail.send")?.capability;
    expect(wired).toEqual(admitted);
    expect(Object.isFrozen(wired)).toBe(true);
  });
});

const admittedCapabilityPins = (admitted: AdmittedCapability): void => {
  // @ts-expect-error a bare string is not a CapabilityName: the builder takes only a parsed name
  admittedCapabilityFrom("msgraph:mail.send", "graph");
  // @ts-expect-error the resource is the catalog's closed set, nothing else
  admittedCapabilityFrom(unwrap(parseCapabilityName("msgraph:mail.send")), "sharepoint");
  // An admitted capability's name is the parsed name it was built from, never widened to a string.
  const name: CapabilityName = admitted.name;
  void name;
};
void admittedCapabilityPins;

// ── BoundAuthority: one binder per source ────────────────────────────────────

describe("BoundAuthority: each binder pairs a run id only with its own source's authority (#73)", () => {
  it("boundFromAdmission binds a decided admission's own run id and plan; boundFromRecord a record's own", () => {
    const admitted = admittedWith(REGISTERED, RUN, UNBROKERED_AUTHORITY);
    const bound = boundFromAdmission(admitted);
    expect([bound.runId, bound.authority]).toEqual([RUN, UNBROKERED_AUTHORITY]);
    const recorded = boundFromRecord(recordedAs({ runId: RUN, dagId: REGISTERED.id, ownerTeam: REGISTERED.team, authority: UNBROKERED_AUTHORITY }));
    expect<BoundAuthority>(recorded).toEqual(bound);
  });

  it("a distributive AdmittedRun narrows by matching its plan's kind, with no cast, to the binder that plan needs", () => {
    const admitted = admittedWith<RunAuthorityPlan>(REGISTERED, RUN, UNBROKERED_AUTHORITY);
    const kind = match<AdmittedRun, string>(admitted)
      .with({ plan: { kind: "user-delegated-pending" } }, (pending) => boundFromEstablishment(pending, NOW, SPAN, MAX).authority.kind)
      .with({ plan: { kind: P.union("unbrokered", "agent", "user-app") } }, (decided) => boundFromAdmission(decided).authority.kind)
      .exhaustive();
    expect(kind).toBe("unbrokered");
    expect(bindAdmission(admitted)).toEqual({ kind: "bound", bound: boundFromAdmission(admittedWith(REGISTERED, RUN, UNBROKERED_AUTHORITY)) });
  });

  it("a distributive BoundAuthority narrows by matching its authority's kind, keeping the very pair it held", () => {
    const bound = boundAs<RunAuthority>(RUN, UNBROKERED_AUTHORITY);
    expect(() => expectDelegatedBound(bound)).toThrow("expected a user-delegated run, got unbrokered");
    expect(isMatching({ authority: { kind: "unbrokered" } } as const, bound)).toBe(true);
  });
});

const boundAuthorityPins = (
  admitted: AdmittedRun,
  pending: AdmittedRun<PendingPlan>,
  decided: AdmittedRun<DecidedPlan>,
  bound: BoundAuthority,
  delegatedBound: BoundAuthority<UserDelegatedAuthority>,
  window: DelegationWindow,
): void => {
  const fields = { runId: RUN, dagId: REGISTERED.id, ownerTeam: REGISTERED.team, authority: UNBROKERED_AUTHORITY };
  // @ts-expect-error a loose { runId, authority } is not a persisted run: the record binder takes the store's read
  boundFromRecord({ runId: RUN, authority: UNBROKERED_AUTHORITY });
  // @ts-expect-error every field of a record, as a literal, is still not one the run store read (#73)
  boundFromRecord(fields);
  // @ts-expect-error delegatedBoundOf takes the same proof: a structural record is refused
  delegatedBoundOf(fields);
  // @ts-expect-error an object literal is not a RecordedRun: only a run store mints one
  const recorded: RecordedRun = fields;
  // @ts-expect-error an AdmittedRun carries a plan, not a recorded authority
  boundFromRecord(admitted);
  // @ts-expect-error a BoundAuthority is not a record: re-binding an already bound pair has no binder
  boundFromRecord(bound);
  // @ts-expect-error a pending admission has no authority to bind until it is established
  boundFromAdmission(pending);
  // @ts-expect-error an AdmittedRun of any plan is not a decided one until it is matched
  boundFromAdmission(admitted);
  // @ts-expect-error a decided admission is never established
  boundFromEstablishment(decided, NOW, SPAN, MAX);
  // @ts-expect-error establishment opens its own window: one opened elsewhere, for any run, is not taken
  boundFromEstablishment(pending, window);
  // @ts-expect-error renewal renews the bound's own window: one renewed elsewhere, for any run, is not taken
  boundFromRenewal(delegatedBound, window);
  // @ts-expect-error a bound of any authority is not a delegated one until it is matched
  const delegated: BoundAuthority<UserDelegatedAuthority> = bound;
  // @ts-expect-error an object literal is not a BoundAuthority: only the binders brand one
  const forged: BoundAuthority = { runId: RUN, authority: UNBROKERED_AUTHORITY };
  void [delegated, forged, recorded];
};
void boundAuthorityPins;

// ── KeycloakLeg: unwired states each key, at least one absent ────────────────

const keycloakLegPins = (): void => {
  const both: KeycloakLeg = { kind: "unwired", credentials: "absent", endpoint: "absent" };
  const credentials: KeycloakLeg = { kind: "unwired", credentials: "absent", endpoint: "set" };
  const endpoint: KeycloakLeg = { kind: "unwired", credentials: "set", endpoint: "absent" };
  // @ts-expect-error an unwired leg has at least one key absent: both set is a wired leg
  const none: KeycloakLeg = { kind: "unwired", credentials: "set", endpoint: "set" };
  // @ts-expect-error each key's state is stated: an unwired leg omitting one is not representable
  const partial: KeycloakLeg = { kind: "unwired", credentials: "absent" };
  // @ts-expect-error a key's state is absent or set, never a list of names that could repeat or name a set key
  const listed: KeycloakLeg = { kind: "unwired", missing: ["KEYCLOAK_TOKEN_URL", "KEYCLOAK_TOKEN_URL"] };
  void [both, credentials, endpoint, none, partial, listed];
};
void keycloakLegPins;
