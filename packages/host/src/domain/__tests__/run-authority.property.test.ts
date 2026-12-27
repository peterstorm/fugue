/**
 * Property tests for run-authority.ts and the modules beside it (run-access.ts,
 * run-authority-views.ts, -drift.ts and -wire.ts): the two-pass run-start
 * planner and the run's access (CT-1, AD-5, AD-12, AD-13, AD-9).
 *
 * Every generated value is built the way production builds it: catalogs
 * through parseCapabilityCatalog, identity topologies through parseHostConfig
 * and planAuthorityLegs, brokering through brokeringOf, delegation windows
 * through openDelegationWindow. Expectations are read from the generated raw
 * data (the catalog record, the leg state, the identity choice), never from
 * the module under test.
 *
 * - pass 1: total, and its outcome is exactly the first applicable refusal in
 *   the declared precedence, else the decided plan or the verify step
 * - the access pass 1 resolves: every brokered name under the catalog's mode,
 *   passThrough exactly the not-brokered names, delegating exactly on a pending
 *   plan; an unbrokered host passes every name through
 * - the composed admission: no verifier call on any static refusal; pass 2
 *   decides signature, then claims, then binding; the grant's token is the step's
 * - parseRunAccess / parseRunAuthority round trips and every refusal
 * - routeRequirement, checkAdmittedAuthority (AD-12, IN-22), planReauthorization
 *   (AD-13), executesAsOf (AD-9), originOf, bindAdmission, boundFromRecord,
 *   delegatedBoundOf, requirementsOf
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { dagId, nodeId, runId, type DagDef, type Result } from "@fuguejs/framework";
import { markTeam } from "../auth.js";
import { brokeringOf, planAuthorityLegs } from "../authority-legs.js";
import {
  admittedCapabilityOf,
  brokeredNamespacesOf,
  classifyCapabilities,
  delegableOf,
  parseCapabilityCatalog,
  parseDelegatedPermissions,
} from "../capability-catalog.js";
import { openDelegationWindow, reauthorizationOpen } from "../delegated-custody.js";
import { parseCustodySeconds } from "./fixtures/custody-seconds.js";
import { durationOfSeconds, epochMsOf } from "../duration.js";
import { parseEntraClientId, parseEntraObjectId, parseEntraTenantId } from "../entra-guid.js";
import { parseDelegatedScope } from "../delegated-scope.js";
import { issuerFor, validateEntraUserTokenClaims } from "../entra-user-token.js";
import { boundFromEstablishment, boundFromRecord, boundFromRenewal } from "../bound-authority.js";
import { redactSecret } from "../redacted-secret.js";
import { accessOf, parseRunAccess, serializeRunAccess, unbrokeredAccessOf } from "../run-access.js";
import {
  admitDelegatedPresentation,
  admitRunStart,
  agentMappingOf,
  bindAdmission,
  bindDelegatedPrincipal,
  delegatedBoundOf,
  describeRunAuthority,
  planReauthorization,
  planRunAuthority,
} from "../run-authority.js";
import { checkAdmittedAuthority } from "../run-authority-drift.js";
import { executesAsOf, originOf, requirementsOf, routeRequirement } from "../run-authority-views.js";
import {
  parseRunAuthority,
  serializeRunAuthority,
  type AuthorityCorruptReason,
  type AuthorityCorruption,
} from "../run-authority-wire.js";
import type {
  AdmissionRefusal,
  AdmissionStep,
  AdmittedAccess,
  AuthorityChange,
  AuthorityLegs,
  AuthorityMode,
  CapabilityCatalog,
  CapabilityResource,
  DelegatedHeader,
  DelegatedPresentation,
  DelegatedTokenExpectation,
  DelegationUnavailableKey,
  EntraClientId,
  EntraPrincipal,
  Initiator,
  PendingPlan,
  PlanRefusal,
  RawCapabilityRequirement,
  RedactedSecret,
  RunAccess,
  RunAuthority,
  RunAuthorityIdentity,
  RunAuthorityInput,
  RunAuthorityPlan,
  UserDelegatedAuthority,
  VerifyDelegatedStep,
} from "../run-authority-contract.js";
import type { NonEmptyArray } from "../primitives.js";
import { agentClientIdOf, delegatedTokenExpectation, hostConfigOf, realmSubjectOf, unwrap } from "./fixtures.js";
import { admittedOf, admittedWith, boundAs, recordedAs } from "./fixtures/admitted-run.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const ISSUER = "https://kc.example.com/realms/fugue-platform";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const OTHER_TENANT = "9e9e9e9e-1111-4222-8333-444444444444";
const BLUEPRINT = "b1b1b1b1-0000-4000-8000-000000000001";
const OTHER_BLUEPRINT = "b2b2b2b2-0000-4000-8000-000000000006";
const AGENT_APP = "a1a1a1a1-0000-4000-8000-000000000002";
const OTHER_AGENT_APP = "a2a2a2a2-0000-4000-8000-000000000003";
const CLIENT_APP = "c0ffee00-1234-4abc-8def-0123456789ab";
const SCOPE = "access_agent";
/** The tenant and scope as the host's parsers brand them: what a parsed leg holds. */
const TENANT_ID = unwrap(parseEntraTenantId(TENANT));
const SCOPE_ID = unwrap(parseDelegatedScope(SCOPE));
const USER_OID = "0b0b0b0b-0000-4000-8000-000000000004";
const OTHER_OID = "0c0c0c0c-0000-4000-8000-000000000005";

const AGENT = agentClientIdOf("fugue-agent-a");
const OTHER_AGENT = agentClientIdOf("fugue-agent-b");
/** Mapped by the DAG, absent from the Entra directory (unreachable for a validated topology). */
const GHOST = agentClientIdOf("fugue-agent-ghost");
const DAG = dagId("dag-a");
const RUN = runId("run-1");
const TEAM = markTeam("team-a");

const NOW_SEC = 1_800_000_000;
const NOW = epochMsOf(NOW_SEC * 1000);
const RUN_WINDOW_SEC = 600;
const CUSTODY_MAX = unwrap(parseCustodySeconds(300, 3600));

const DELEGATION_ENV: Readonly<Record<string, string>> = {
  DELEGATED_CUSTODY_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.from(new Uint8Array(32).fill(7)).toString("base64") } }),
  DELEGATED_CLIENT_APPS: CLIENT_APP,
  DELEGATED_SCOPE: SCOPE,
};

type Model = "agent-id" | "app-registration";
type LegState = "entra-dark" | "delegation-dark" | "delegating";
const MODELS: readonly Model[] = ["agent-id", "app-registration"];
const LEG_STATES: readonly LegState[] = ["entra-dark", "delegation-dark", "delegating"];

const legsOf = (env: Readonly<Record<string, string>>): AuthorityLegs =>
  unwrap(planAuthorityLegs(hostConfigOf(env), ISSUER));

const entraEnv = (model: Model, agents: Readonly<Record<string, string>>): Record<string, string> => ({
  AGENT_CLIENT_MAP: JSON.stringify(Object.fromEntries(Object.keys(agents).map((a) => [`dag-of-${a}`, a]))),
  ENTRA_TENANT_ID: TENANT,
  ENTRA_AGENT_IDENTITIES: JSON.stringify(agents),
  ENTRA_IDENTITY_MODEL: model,
  ...(model === "agent-id"
    ? { ENTRA_AGENT_BLUEPRINTS: JSON.stringify(Object.fromEntries(Object.keys(agents).map((a) => [a, BLUEPRINT_OF[a]]))) }
    : {}),
});

const DIRECTORY = { [AGENT]: AGENT_APP, [OTHER_AGENT]: OTHER_AGENT_APP };
/** Under agent-id, each agent's own blueprint (ENTRA_AGENT_BLUEPRINTS). */
const BLUEPRINT_OF: Readonly<Record<string, string>> = { [AGENT]: BLUEPRINT, [OTHER_AGENT]: OTHER_BLUEPRINT };

const LEGS: ReadonlyMap<string, AuthorityLegs> = new Map(
  MODELS.flatMap((model) =>
    LEG_STATES.map((state) => [
      `${state}/${model}`,
      legsOf({
        ...(state === "entra-dark" ? { ENTRA_TENANT_ID: TENANT } : entraEnv(model, DIRECTORY)),
        ...(state === "delegating" ? DELEGATION_ENV : {}),
      }),
    ]),
  ),
);
const legsFor = (state: LegState, model: Model): AuthorityLegs => LEGS.get(`${state}/${model}`)!;

/** A delegating topology whose directory no longer holds AGENT (a configuration change since establishment). */
const legsWithoutAgent = (model: Model): AuthorityLegs =>
  legsOf({ ...entraEnv(model, { [OTHER_AGENT]: OTHER_AGENT_APP }), ...DELEGATION_ENV });

/** What delegationOf names for each dark state: read from the configuration, not from the module. */
const MISSING: Readonly<Record<Exclude<LegState, "delegating">, NonEmptyArray<DelegationUnavailableKey>>> = {
  "entra-dark": ["ENTRA_AGENT_IDENTITIES"],
  "delegation-dark": ["DELEGATED_CUSTODY_KEYS", "DELEGATED_CLIENT_APPS", "DELEGATED_SCOPE"],
};

/** INV-5 read from the deployment: the agent's own blueprint under agent-id, its own app id under app-registration. */
const audienceFor = (model: Model): EntraClientId => unwrap(parseEntraClientId(model === "agent-id" ? BLUEPRINT : AGENT_APP));

// ── Catalogs and requirements ────────────────────────────────────────────────

const BROKERED_POOL = [
  "msgraph:mail.send",
  "msgraph:sites.read",
  "msgraph:files.read",
  "dynamics:read",
  "dynamics:write",
  "crm:accounts.read",
  "crm:contacts.read",
] as const;
const PASS_POOL = ["http", "llm", "mycorp:widget"] as const;
const ALL_NAMES: readonly string[] = [...BROKERED_POOL, ...PASS_POOL];

type RawEntry =
  | { readonly authority: "app"; readonly resource: CapabilityResource }
  | { readonly authority: "delegated"; readonly resource: CapabilityResource; readonly permissions: readonly string[] };
type RawCatalog = Readonly<Record<string, RawEntry>>;

/** Delegated permissions as an operator might list them: any order, repeats allowed (ADR-0106). */
const PERMISSION_POOL = ["User.Read", "Mail.Send", "Sites.Read.All", "user_impersonation"] as const;

const resourceArb = fc.constantFrom<CapabilityResource>("graph", "dynamics");

/** An entry for `name`: delegated, a built-in capability's permissions are drawn from its delegable ones (ADR-0109). */
const entryArbFor = (name: string): fc.Arbitrary<RawEntry> =>
  fc.oneof(
    fc.record({ authority: fc.constant("app" as const), resource: resourceArb }),
    fc.record({
      authority: fc.constant("delegated" as const),
      resource: resourceArb,
      permissions: fc.array(fc.constantFrom(...(delegableOf(name)?.permitted ?? PERMISSION_POOL)), { minLength: 1, maxLength: 5 }),
    }),
  );

/** The permissions a raw delegated entry is admitted with: its names, sorted, without repeats. */
const admittedPermissionsOf = (entry: RawEntry | undefined): readonly string[] | undefined =>
  entry?.authority === "delegated" ? [...new Set(entry.permissions)].sort() : undefined;
const rawCatalogArb: fc.Arbitrary<RawCatalog> = fc
  .uniqueArray(fc.constantFrom(...BROKERED_POOL))
  .chain((names) => fc.tuple(...names.map((name) => entryArbFor(name).map((entry) => [name, entry] as const))))
  .map((entries) => Object.fromEntries(entries));

const catalogOf = (raw: RawCatalog): CapabilityCatalog => unwrap(parseCapabilityCatalog(raw));

const namespaceOf = (name: string): string | undefined => (name.includes(":") ? name.slice(0, name.indexOf(":")) : undefined);

/** The namespace rule read from the raw catalog: the built-ins plus every key's prefix. */
const namespacesOf = (raw: RawCatalog): ReadonlySet<string> =>
  new Set(["msgraph", "dynamics", ...Object.keys(raw).flatMap((key) => namespaceOf(key) ?? [])]);

type NameClass = "brokered" | "unknown" | "not-brokered";

const classOf = (raw: RawCatalog, name: string): NameClass => {
  if (Object.hasOwn(raw, name)) return "brokered";
  const namespace = namespaceOf(name);
  return namespace !== undefined && namespacesOf(raw).has(namespace) ? "unknown" : "not-brokered";
};

const requirementsFrom = (names: readonly string[]): RawCapabilityRequirement[] =>
  names.map((capability, i) => ({ nodeId: nodeId(`n${i}`), capability }));

const requirementsArb = (pool: readonly string[], maxLength = 8): fc.Arbitrary<RawCapabilityRequirement[]> =>
  fc.array(fc.constantFrom(...pool), { maxLength }).map(requirementsFrom);

const uniqueSorted = (names: Iterable<string>): string[] => [...new Set(names)].sort();

// ── Identities, headers, presentations ───────────────────────────────────────

type IdentityChoice = "admin" | "team" | "user" | "user-other-oid" | "user-other-tid";
const IDENTITY_CHOICES: readonly IdentityChoice[] = ["admin", "team", "user", "user-other-oid", "user-other-tid"];

const principal = (oid: string, tid: string): EntraPrincipal => ({
  oid: unwrap(parseEntraObjectId(oid)),
  tid: unwrap(parseEntraTenantId(tid)),
});
const SUB = realmSubjectOf("realm-user-1");
const userOf = (entra: EntraPrincipal): RunAuthorityIdentity => ({ kind: "user", sub: SUB, azp: "fugue-portal", entra });
const USER = userOf(principal(USER_OID, TENANT));
const INITIATOR: Initiator = { realmSub: SUB, entra: principal(USER_OID, TENANT) };

const identityOf = (choice: IdentityChoice): RunAuthorityIdentity => {
  if (choice === "admin") return { kind: "admin" };
  if (choice === "team") return { kind: "team", team: TEAM, label: "ci" };
  if (choice === "user-other-oid") return userOf(principal(OTHER_OID, TENANT));
  if (choice === "user-other-tid") return userOf(principal(USER_OID, OTHER_TENANT));
  return USER;
};

type HeaderChoice = DelegatedHeader["kind"];
const HEADER_CHOICES: readonly HeaderChoice[] = ["absent", "present", "malformed"];
const headerOf = (choice: HeaderChoice, token: RedactedSecret): DelegatedHeader =>
  choice === "present" ? { kind: "present", token } : { kind: choice };

type AgentChoice = "mapped" | "ghost" | "unmapped";

/** A claim set every check accepts at NOW for `expect`, presented by `oid`. */
const claimsFor = (expect: DelegatedTokenExpectation, overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> => ({
  ver: "2.0",
  iss: issuerFor(expect.tenant),
  tid: expect.tenant,
  aud: expect.audience,
  azp: CLIENT_APP,
  oid: USER_OID,
  scp: `User.Read ${SCOPE}`,
  nbf: NOW_SEC - 30,
  exp: NOW_SEC + 3600,
  ...overrides,
});

type PresentationChoice =
  | { readonly kind: "rejected"; readonly reason: "malformed" | "signature" }
  | { readonly kind: "verified"; readonly claims: "valid" | "wrong-audience" | "expired" | "foreign-client" | "not-object" };

const presentationArb: fc.Arbitrary<PresentationChoice> = fc.oneof(
  fc.constantFrom("malformed" as const, "signature" as const).map((reason) => ({ kind: "rejected" as const, reason })),
  fc
    .constantFrom("valid" as const, "wrong-audience" as const, "expired" as const, "foreign-client" as const, "not-object" as const)
    .map((claims) => ({ kind: "verified" as const, claims })),
);

const presentationOf = (choice: PresentationChoice, expect: DelegatedTokenExpectation): DelegatedPresentation => {
  if (choice.kind === "rejected") return { kind: "signature-rejected", reason: choice.reason };
  const overrides: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    valid: {},
    "wrong-audience": { aud: OTHER_AGENT_APP },
    expired: { exp: NOW_SEC - 3600 },
    "foreign-client": { azp: OTHER_AGENT_APP },
  };
  const claims = choice.claims === "not-object" ? "not-a-claim-set" : claimsFor(expect, overrides[choice.claims]);
  return { kind: "signature-verified", claims };
};

// ── Pass 1 scenarios and their oracle ────────────────────────────────────────

type Scenario = {
  readonly raw: RawCatalog;
  readonly requirements: readonly RawCapabilityRequirement[];
  readonly brokered: boolean;
  readonly state: LegState;
  readonly model: Model;
  readonly identity: IdentityChoice;
  readonly agent: AgentChoice;
  readonly header: HeaderChoice;
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  raw: rawCatalogArb,
  requirements: requirementsArb(ALL_NAMES),
  brokered: fc.boolean(),
  state: fc.constantFrom(...LEG_STATES),
  model: fc.constantFrom(...MODELS),
  identity: fc.constantFrom(...IDENTITY_CHOICES),
  agent: fc.constantFrom<AgentChoice>("mapped", "ghost", "unmapped"),
  header: fc.constantFrom(...HEADER_CHOICES),
});

const inputOf = (s: Scenario, token: RedactedSecret): RunAuthorityInput => ({
  dagId: DAG,
  identity: identityOf(s.identity),
  agent: s.agent === "unmapped" ? { kind: "unmapped" } : { kind: "mapped", agentClientId: s.agent === "ghost" ? GHOST : AGENT },
  requirements: s.requirements,
  brokering: brokeringOf(s.brokered ? ISSUER : undefined, legsFor(s.state, s.model), catalogOf(s.raw)),
  header: headerOf(s.header, token),
});

type Expected =
  | { readonly kind: "refused"; readonly refusal: PlanRefusal }
  | { readonly kind: "decided"; readonly plan: "unbrokered" | "agent" | "user-app" }
  | { readonly kind: "verify" };

const refused = (refusal: PlanRefusal): Expected => ({ kind: "refused", refusal });

const delegatedRequirementsOf = (s: Scenario): readonly RawCapabilityRequirement[] =>
  s.requirements.filter(({ capability }) => s.raw[capability]?.authority === "delegated");

/** The declared precedence, read off the scenario's raw facts. */
const expectedPass1 = (s: Scenario): Expected => {
  if (!s.brokered) return s.header === "absent" ? { kind: "decided", plan: "unbrokered" } : refused({ kind: "delegated-token-unexpected" });
  const unknown = s.requirements.filter(({ capability }) => classOf(s.raw, capability) === "unknown");
  const [firstUnknown, ...restUnknown] = unknown;
  if (firstUnknown !== undefined) return refused({ kind: "capability-unknown", capabilities: [firstUnknown, ...restUnknown] });
  if (s.agent === "unmapped") return refused({ kind: "agent-client-unmapped", dagId: DAG });
  const [firstDelegated, ...restDelegated] = delegatedRequirementsOf(s);
  const user = s.identity.startsWith("user");
  if (firstDelegated === undefined) {
    if (s.header !== "absent") return refused({ kind: "delegated-token-unexpected" });
    return { kind: "decided", plan: user ? "user-app" : "agent" };
  }
  if (!user) return refused({ kind: "delegated-capability-requires-user", ...firstDelegated });
  if (s.state !== "delegating") return refused({ kind: "delegation-unconfigured", missing: MISSING[s.state] });
  if (s.agent === "ghost") return refused({ kind: "agent-client-unmapped", dagId: DAG });
  if (s.header === "absent") {
    return refused({ kind: "delegated-token-required", requirements: [firstDelegated, ...restDelegated], audience: audienceFor(s.model) });
  }
  return s.header === "malformed" ? refused({ kind: "delegated-token-invalid", reason: "malformed" }) : { kind: "verify" };
};

const outcomeOf = (result: Result<AdmissionStep, PlanRefusal>): Expected => {
  if (!result.ok) return refused(result.error);
  const step = result.value;
  return step.kind === "verify-delegated" ? { kind: "verify" } : { kind: "decided", plan: step.plan.kind as "unbrokered" | "agent" | "user-app" };
};

type AccessView = { readonly kind: string; readonly app: string[]; readonly delegated: string[]; readonly passThrough: string[] };

/** An access as plain sorted names, so two accesses compare by content. */
const accessView = (access: AdmittedAccess): AccessView => ({
  kind: access.kind,
  app: access.kind === "unbrokered" ? [] : uniqueSorted(access.app.keys()),
  delegated: access.kind === "delegating" ? uniqueSorted(access.delegated.keys()) : [],
  passThrough: uniqueSorted(access.passThrough),
});

/** What pass 1's access must hold for a brokered scenario: every name by the raw catalog's mode. */
const expectedAccessView = (raw: RawCatalog, requirements: readonly RawCapabilityRequirement[]): AccessView => {
  const names = requirements.map(({ capability }) => capability);
  const byMode = (mode: AuthorityMode): string[] => uniqueSorted(names.filter((name) => raw[name]?.authority === mode));
  const delegated = byMode("delegated");
  return {
    kind: delegated.length > 0 ? "delegating" : "app",
    app: byMode("app"),
    delegated,
    passThrough: uniqueSorted(names.filter((name) => classOf(raw, name) === "not-brokered")),
  };
};

const accessOfStep = (step: AdmissionStep): AdmittedAccess =>
  step.kind === "verify-delegated" ? step.pending.access : step.plan.access;

// ── Admitted authorities (every kind, through the real planner) ──────────────

const T0 = NOW;
const windowOf = (runSec: number) => openDelegationWindow(T0, durationOfSeconds(runSec), CUSTODY_MAX);

const verified = (step: VerifyDelegatedStep): PendingPlan =>
  unwrap(admitDelegatedPresentation(step, { kind: "signature-verified", claims: claimsFor(step.expect) }, NOW));

const delegatedAuthorityOf = (pending: PendingPlan, runSec = RUN_WINDOW_SEC): UserDelegatedAuthority => ({
  kind: "user-delegated",
  agentClientId: pending.agentClientId,
  initiator: pending.initiator,
  access: pending.access,
  delegation: windowOf(runSec),
});

/** Pass 1's step for a run with `requirements` (every name admissible under `raw`). */
const stepUnder = (raw: RawCatalog, brokered: boolean, model: Model, requirements: readonly RawCapabilityRequirement[], who: "agent" | "user"): AdmissionStep => {
  const delegating = brokered && requirements.some(({ capability }) => raw[capability]?.authority === "delegated");
  return unwrap(
    planRunAuthority({
      dagId: DAG,
      identity: delegating || who === "user" ? USER : { kind: "admin" },
      agent: { kind: "mapped", agentClientId: AGENT },
      requirements,
      brokering: brokeringOf(brokered ? ISSUER : undefined, legsFor("delegating", model), catalogOf(raw)),
      header: delegating ? { kind: "present", token: redactSecret("t") } : { kind: "absent" },
    }),
  );
};

/** The authority a pass-1 step ends up holding: a decided plan as it is, a verify step verified and established. */
const authorityOfStep = (step: AdmissionStep): RunAuthority =>
  step.kind === "decided" ? step.plan : delegatedAuthorityOf(verified(step));

/** The authority a run admitted with `requirements` (every name admissible under `raw`) ends up holding. */
const admitUnder = (raw: RawCatalog, brokered: boolean, model: Model, requirements: readonly RawCapabilityRequirement[], who: "agent" | "user"): RunAuthority =>
  authorityOfStep(stepUnder(raw, brokered, model, requirements, who));

type Admitted = {
  readonly raw: RawCatalog;
  readonly requirements: readonly RawCapabilityRequirement[];
  readonly brokered: boolean;
  readonly model: Model;
  readonly step: AdmissionStep;
  readonly authority: RunAuthority;
};

const admittedArb: fc.Arbitrary<Admitted> = fc
  .record({
    raw: rawCatalogArb,
    picks: fc.array(fc.nat(), { maxLength: 8 }),
    brokered: fc.boolean(),
    model: fc.constantFrom(...MODELS),
    who: fc.constantFrom("agent" as const, "user" as const),
  })
  .map(({ raw, picks, brokered, model, who }) => {
    const pool = [...Object.keys(raw), ...PASS_POOL];
    const requirements = requirementsFrom(picks.map((p) => pool[p % pool.length]!));
    const step = stepUnder(raw, brokered, model, requirements, who);
    return { raw, requirements, brokered, model, step, authority: authorityOfStep(step) };
  });

/** A pending plan as pass 2 admits one: through the real planner and a verified presentation, grant and all. */
const pendingArb: fc.Arbitrary<PendingPlan> = admittedArb
  .map(({ step }) => step)
  .filter((step): step is VerifyDelegatedStep => step.kind === "verify-delegated")
  .map(verified);

const roundTrip = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

// ── Pass 1 ───────────────────────────────────────────────────────────────────

describe("planRunAuthority (pass 1)", () => {
  test("FR-006, FR-007: pass 1 is total and its outcome is exactly the first applicable refusal in the precedence", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const actual = planRunAuthority(inputOf(s, redactSecret("token")));
        expect(outcomeOf(actual)).toEqual(expectedPass1(s));
      }),
      { numRuns: 500 },
    );
  });

  test("capability-unknown outranks every other refusal, naming every unknown requirement in inventory order", async () => {
    await fc.assert(
      fc.property(scenarioArb, fc.constantFrom("msgraph:nope", "dynamics:nope"), (s, unknown) => {
        const requirements = [...s.requirements, { nodeId: nodeId("late"), capability: unknown }];
        const actual = planRunAuthority(inputOf({ ...s, requirements, brokered: true }, redactSecret("token")));
        expect(actual.ok).toBe(false);
        if (actual.ok) return;
        expect(actual.error.kind).toBe("capability-unknown");
        if (actual.error.kind !== "capability-unknown") return;
        expect([...actual.error.capabilities]).toEqual(requirements.filter(({ capability }) => classOf(s.raw, capability) === "unknown"));
      }),
    );
  });

  test("every decided brokered plan and verify step carries pass 1's access: each brokered name under the catalog's mode, passThrough exactly the not-brokered names, disjoint", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const actual = planRunAuthority(inputOf({ ...s, brokered: true }, redactSecret("token")));
        if (!actual.ok) return;
        const access = accessOfStep(actual.value);
        expect(accessView(access)).toEqual(expectedAccessView(s.raw, s.requirements));
        if (access.kind === "unbrokered") throw new Error("a brokered host admitted unbrokered access");
        for (const [name, entry] of [...access.app, ...(access.kind === "delegating" ? access.delegated : [])]) {
          expect<string>(entry.capability.name).toBe(name);
          expect(entry.capability.resource).toBe(s.raw[name]!.resource);
          expect(entry.mode).toBe(s.raw[name]!.authority);
        }
        expect(access.kind === "delegating").toBe(actual.value.kind === "verify-delegated");
      }),
      { numRuns: 300 },
    );
  });

  test("FR-007: verify-delegated only with a wired directory, a mapped agent, the owner's audience, no unknown capability and the step's own token", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const token = redactSecret("compact.jwt.value");
        const actual = planRunAuthority(inputOf(s, token));
        if (!actual.ok || actual.value.kind !== "verify-delegated") return;
        const step = actual.value;
        expect([s.brokered, s.state, s.agent, s.header]).toEqual([true, "delegating", "mapped", "present"]);
        expect(step.token).toBe(token);
        expect(step.expect).toEqual(delegatedTokenExpectation({ tenant: TENANT, audience: audienceFor(s.model), clients: [CLIENT_APP], scope: SCOPE }));
        expect(step.pending.agentClientId).toBe(AGENT);
        const identity = identityOf(s.identity);
        if (identity.kind !== "user") throw new Error("only a user run reaches the verify step");
        expect(step.pending.initiator).toEqual({ realmSub: SUB, entra: identity.entra });
      }),
      { numRuns: 300 },
    );
  });

  test("FR-018: on an unbrokered host every requirement passes through and the principal follows the identity", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const actual = planRunAuthority(inputOf({ ...s, brokered: false, header: "absent" }, redactSecret("t")));
        const plan = unwrap(actual);
        if (plan.kind !== "decided" || plan.plan.kind !== "unbrokered") throw new Error("expected a decided unbrokered plan");
        expect(accessView(plan.plan.access)).toEqual({
          kind: "unbrokered",
          app: [],
          delegated: [],
          passThrough: uniqueSorted(s.requirements.map(({ capability }) => capability)),
        });
        const user = identityOf(s.identity);
        expect(plan.plan.principal).toEqual(user.kind === "user" ? { kind: "user", initiator: { realmSub: SUB, entra: user.entra } } : { kind: "agent" });
      }),
    );
  });

  test("a mapped agent absent from the directory refuses agent-client-unmapped, never an audience", () => {
    for (const model of MODELS) {
      const actual = planRunAuthority({
        ...inputOf(
          { raw: { "msgraph:files.read": { authority: "delegated", resource: "graph", permissions: ["User.Read"] } }, requirements: requirementsFrom(["msgraph:files.read"]), brokered: true, state: "delegating", model, identity: "user", agent: "ghost", header: "absent" },
          redactSecret("t"),
        ),
      });
      expect(actual).toEqual({ ok: false, error: { kind: "agent-client-unmapped", dagId: DAG } });
    }
  });
});

// ── describeRunAuthority: pass 1's caller-independent half ───────────────────

type BrokeredNow = Extract<RunAuthorityInput["brokering"], { readonly kind: "brokered" }>;

/** A brokered scenario's input and the BrokeringNow it was built over. */
const brokeredInputOf = (s: Scenario, token: RedactedSecret): { readonly input: RunAuthorityInput; readonly brokering: BrokeredNow } => {
  const input = inputOf({ ...s, brokered: true }, token);
  if (input.brokering.kind !== "brokered") throw new Error("a brokered scenario built an unbrokered host");
  return { input, brokering: input.brokering };
};

/** The refusal a description names: its Err, or a delegating run's unready delegation; none for an admissible one. */
const describedRefusalOf = (described: ReturnType<typeof describeRunAuthority>): PlanRefusal | undefined => {
  if (!described.ok) return described.error;
  const run = described.value;
  return run.kind === "delegating" && run.delegation.kind !== "ready" ? run.delegation.refusal : undefined;
};

/** The refusals pass 1 decides from the DAG and the boot values alone, whoever calls. */
const CALLER_INDEPENDENT: ReadonlySet<PlanRefusal["kind"]> = new Set(["capability-unknown", "agent-client-unmapped", "delegation-unconfigured"]);

/** What the description must be, read off the scenario's raw facts in admission's order. */
const expectedDescription = (s: Scenario): string => {
  if (s.requirements.some(({ capability }) => classOf(s.raw, capability) === "unknown")) return "refused:capability-unknown";
  if (s.agent === "unmapped") return "refused:agent-client-unmapped";
  if (delegatedRequirementsOf(s).length === 0) return "app";
  if (s.state !== "delegating") return "delegating:unconfigured";
  return s.agent === "ghost" ? "delegating:agent-unmapped" : "delegating:ready";
};

const descriptionTag = (described: ReturnType<typeof describeRunAuthority>): string => {
  if (!described.ok) return `refused:${described.error.kind}`;
  const run = described.value;
  return run.kind === "app" ? "app" : `delegating:${run.delegation.kind}`;
};

describe("describeRunAuthority (pass 1's decision order, before the caller)", () => {
  test("its outcome follows admission's order: classify, the agent mapping, the access, the delegation leg, the audience", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const { input, brokering } = brokeredInputOf(s, redactSecret("t"));
        expect(descriptionTag(describeRunAuthority(input, brokering))).toBe(expectedDescription(s));
      }),
      { numRuns: 500 },
    );
  });

  test("a caller doing what the description says (a user, a token exactly when it delegates) is refused exactly its refusal, else admitted to the described access", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const token = redactSecret("compact.jwt.value");
        const { input, brokering } = brokeredInputOf(s, token);
        const described = describeRunAuthority(input, brokering);
        const delegating = described.ok && described.value.kind === "delegating";
        const compliant: RunAuthorityInput = { ...input, identity: USER, header: delegating ? { kind: "present", token } : { kind: "absent" } };
        const admitted = planRunAuthority(compliant);
        const refusal = describedRefusalOf(described);
        if (refusal !== undefined) {
          expect(admitted).toEqual({ ok: false, error: refusal });
          return;
        }
        const step = unwrap(admitted);
        if (!described.ok) throw new Error("an Err description names its refusal");
        expect(accessView(accessOfStep(step))).toEqual(accessView(described.value.access));
        expect(step.kind).toBe(delegating ? "verify-delegated" : "decided");
        if (step.kind === "verify-delegated" && described.value.kind === "delegating" && described.value.delegation.kind === "ready") {
          expect(step.expect).toEqual(described.value.delegation.expect);
        }
      }),
      { numRuns: 500 },
    );
  });

  test("for every caller, a refusal admission decides from the DAG and the boot values alone is the description's refusal", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const { input, brokering } = brokeredInputOf(s, redactSecret("t"));
        const described = describeRunAuthority(input, brokering);
        const admitted = planRunAuthority(input);
        if (!described.ok) expect(admitted).toEqual(described);
        if (!admitted.ok && CALLER_INDEPENDENT.has(admitted.error.kind)) expect<PlanRefusal | undefined>(admitted.error).toEqual(describedRefusalOf(described));
      }),
      { numRuns: 500 },
    );
  });

  test("the described requirements are the brokered ones in inventory order, each under its catalog scope; the delegation names the leg's tenant and scope and the owner's audience", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const { input, brokering } = brokeredInputOf(s, redactSecret("t"));
        const described = describeRunAuthority(input, brokering);
        if (!described.ok) return;
        const run = described.value;
        expect(run.agentClientId).toBe(s.agent === "ghost" ? GHOST : AGENT);
        expect(run.brokered.map(({ nodeId: node, scope }): readonly string[] => [node, scope.name])).toEqual(
          s.requirements.filter(({ capability }) => classOf(s.raw, capability) === "brokered").map(({ nodeId: node, capability }) => [node, capability]),
        );
        if (run.kind !== "delegating") {
          expect(delegatedRequirementsOf(s)).toEqual([]);
          return;
        }
        // A delegating run names the requirements it delegates, non-empty by type, in inventory order.
        expect<readonly RawCapabilityRequirement[]>(run.delegated).toEqual(delegatedRequirementsOf(s));
        if (run.delegation.kind === "unconfigured") return;
        expect([run.delegation.leg.directory.tenant, run.delegation.leg.delegation.scope]).toEqual([TENANT_ID, SCOPE_ID]);
        if (run.delegation.kind === "ready") expect(run.delegation.expect.audience).toBe(audienceFor(s.model));
      }),
      { numRuns: 300 },
    );
  });
});

// ── agentMappingOf: the DAG's agent, as the manifest reads it ───────────────

const DAG_NAME = fc.stringMatching(/^[a-z][a-z0-9-]{0,11}$/);
const PROTOTYPE_NAMES = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"] as const;

describe("agentMappingOf (AGENT_CLIENT_MAP read for one DAG)", () => {
  test("a DAG with its own entry is mapped to exactly that agent client", async () => {
    await fc.assert(
      fc.property(fc.dictionary(DAG_NAME, DAG_NAME), DAG_NAME, DAG_NAME, (others, dag, client) => {
        const map = { ...others, [dag]: client };
        expect(agentMappingOf(map, dagId(dag))).toEqual({ kind: "mapped", agentClientId: agentClientIdOf(client) });
      }),
      { numRuns: 300 },
    );
  });

  test("a DAG without its own entry is unmapped, never defaulted to another DAG's agent or its own id", async () => {
    await fc.assert(
      fc.property(fc.dictionary(DAG_NAME, DAG_NAME), DAG_NAME, (entries, dag) => {
        const { [dag]: _dropped, ...map } = entries;
        expect(agentMappingOf(map, dagId(dag))).toEqual({ kind: "unmapped" });
      }),
      { numRuns: 300 },
    );
  });

  test("an inherited Object.prototype name is unmapped, so no prototype member becomes an agent client", () => {
    for (const name of PROTOTYPE_NAMES) expect(agentMappingOf({}, dagId(name))).toEqual({ kind: "unmapped" });
  });

  test("the mapping describeRunAuthority reads from it refuses an unmapped DAG agent-client-unmapped, app-only or delegating", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const { input, brokering } = brokeredInputOf(s, redactSecret("t"));
        const map = s.agent === "unmapped" ? {} : { [DAG]: s.agent === "ghost" ? GHOST : AGENT };
        expect(descriptionTag(describeRunAuthority({ ...input, agent: agentMappingOf(map, DAG) }, brokering))).toBe(expectedDescription(s));
      }),
      { numRuns: 300 },
    );
  });
});

// ── accessOf and unbrokeredAccessOf ──────────────────────────────────────────

describe("accessOf and unbrokeredAccessOf", () => {
  test("accessOf keys every brokered requirement by name under its catalog mode, delegating iff any is delegated, with nothing passed through", async () => {
    await fc.assert(
      fc.property(rawCatalogArb, fc.array(fc.nat(), { maxLength: 8 }), (raw, picks) => {
        const keys = Object.keys(raw);
        const requirements = requirementsFrom(keys.length === 0 ? [] : picks.map((p) => keys[p % keys.length]!));
        const access = accessOf(unwrap(classifyCapabilities(catalogOf(raw), requirements)));
        expect(accessView(access)).toEqual(expectedAccessView(raw, requirements));
        const catalog = catalogOf(raw);
        for (const [name, entry] of [...access.app, ...(access.kind === "delegating" ? access.delegated : [])]) {
          expect(entry.capability).toEqual(admittedCapabilityOf(catalog.get(name)!));
        }
      }),
    );
  });

  test("the access constructor holds its invariant: one capability under two modes is a defect, never a silently overlapping access", () => {
    const name = "msgraph:mail.send";
    const entries: { readonly [M in AuthorityMode]: RawEntry } = {
      app: { authority: "app", resource: "graph" },
      delegated: { authority: "delegated", resource: "graph", permissions: ["Mail.Send"] },
    };
    const under = (authority: AuthorityMode) => unwrap(classifyCapabilities(catalogOf({ [name]: entries[authority] }), requirementsFrom([name])));
    expect(() => accessOf([...under("app"), ...under("delegated")])).toThrow("invariant");
  });

  test("unbrokeredAccessOf passes every requirement name through", async () => {
    await fc.assert(
      fc.property(requirementsArb([...ALL_NAMES, "anything", "MSGRAPH:x"]), (requirements) => {
        const access = unbrokeredAccessOf(requirements);
        expect(access.kind).toBe("unbrokered");
        expect(uniqueSorted(access.passThrough)).toEqual(uniqueSorted(requirements.map(({ capability }) => capability)));
      }),
    );
  });
});

// ── The composed admission: pass 1, the verifier on demand, pass 2 ───────────

describe("the composed admission (pass 1, verifier, pass 2)", () => {
  /** admitRunStart, the composition production runs, under a counting fake verifier that records each step it was given. */
  const admit = async (
    input: RunAuthorityInput,
    presentation: (step: VerifyDelegatedStep) => DelegatedPresentation,
  ): Promise<{ readonly result: Result<RunAuthorityPlan, AdmissionRefusal>; readonly verified: readonly VerifyDelegatedStep[] }> => {
    const verified: VerifyDelegatedStep[] = [];
    const verify = async (step: VerifyDelegatedStep): Promise<DelegatedPresentation> => {
      verified.push(step);
      return presentation(step);
    };
    return { result: await admitRunStart(input, verify, () => NOW), verified };
  };

  test("FR-007, AS-023: no verifier call on any static refusal, and pass 2 decides signature, then claims, then binding", async () => {
    await fc.assert(
      fc.property(scenarioArb, presentationArb, async (s, choice) => {
        const token = redactSecret("compact.jwt.value");
        const input = inputOf(s, token);
        const { result, verified } = await admit(input, (step) => presentationOf(choice, step.expect));
        const verifierCalls = verified.length;
        const pass1 = expectedPass1(s);
        if (pass1.kind !== "verify") {
          expect(verifierCalls).toBe(0);
          if (pass1.kind === "refused") expect(result).toEqual({ ok: false, error: pass1.refusal });
          return;
        }
        expect(verifierCalls).toBe(1);
        const step = unwrap(planRunAuthority(input));
        if (step.kind !== "verify-delegated") throw new Error("expected the verify step");
        expect(verified[0]).toEqual(step);
        const presentation = presentationOf(choice, step.expect);
        if (presentation.kind === "signature-rejected") {
          expect(result).toEqual({ ok: false, error: { kind: "delegated-token-invalid", reason: presentation.reason } });
          return;
        }
        const claims = validateEntraUserTokenClaims(presentation.claims, step.expect, NOW);
        if (!claims.ok) {
          expect(result).toEqual(claims);
          return;
        }
        const field = s.identity === "user-other-oid" ? "oid" : s.identity === "user-other-tid" ? "tid" : undefined;
        if (field !== undefined) {
          expect(result).toEqual({ ok: false, error: { kind: "identity-binding-mismatch", field } });
          return;
        }
        const pending = unwrap(result);
        if (pending.kind !== "user-delegated-pending") throw new Error("expected a pending plan");
        expect(pending.grant.token).toBe(token);
        expect(pending.grant.claims).toEqual(claims.value);
        expect({ agentClientId: pending.agentClientId, initiator: pending.initiator, access: pending.access }).toEqual(step.pending);
      }),
      { numRuns: 500 },
    );
  });
});

describe("bindDelegatedPrincipal", () => {
  test("FR-009, AS-021: the realm and verified principals bind iff oid and tid are both equal; oid is checked first", async () => {
    const oids = [USER_OID, OTHER_OID];
    const tids = [TENANT, OTHER_TENANT];
    await fc.assert(
      fc.property(fc.constantFrom(...oids), fc.constantFrom(...tids), fc.constantFrom(...oids), fc.constantFrom(...tids), (ro, rt, vo, vt) => {
        const realm = principal(ro, rt);
        const expect_ = delegatedTokenExpectation({ tenant: vt, audience: AGENT_APP, clients: [CLIENT_APP], scope: SCOPE });
        const claims = unwrap(validateEntraUserTokenClaims(claimsFor(expect_, { oid: vo }), expect_, NOW));
        const actual = bindDelegatedPrincipal(realm, claims);
        if (ro !== vo) expect(actual).toEqual({ ok: false, error: { kind: "identity-binding-mismatch", field: "oid" } });
        else if (rt !== vt) expect(actual).toEqual({ ok: false, error: { kind: "identity-binding-mismatch", field: "tid" } });
        else expect(actual).toEqual({ ok: true, value: realm });
      }),
    );
  });
});

// ── originOf, executesAsOf ───────────────────────────────────────────────────

describe("originOf and executesAsOf", () => {
  test("CT-4: originOf is {agent} for an agent run and {user, initiator's realm sub} for a user run, both naming the agent", async () => {
    await fc.assert(
      fc.property(admittedArb, ({ authority }) => {
        if (authority.kind === "unbrokered") return;
        expect(originOf(authority)).toEqual(
          authority.kind === "agent"
            ? { kind: "agent", agentClientId: AGENT }
            : { kind: "user", sub: SUB, agentClientId: AGENT },
        );
      }),
    );
  });

  test("AD-9: executesAsOf names the agent for every app capability and the initiator exactly for the delegated ones", async () => {
    await fc.assert(
      fc.property(admittedArb, ({ raw, requirements, authority }) => {
        const shown = executesAsOf(authority);
        if (authority.kind === "unbrokered") {
          expect(shown).toEqual({ kind: "unbrokered" });
          return;
        }
        const names = requirements.map(({ capability }) => capability);
        const byMode = (mode: AuthorityMode) => uniqueSorted(names.filter((name) => raw[name]?.authority === mode));
        const [first, ...rest] = byMode("delegated");
        expect(shown).toEqual(
          first === undefined
            ? { kind: "app", agent: AGENT, asAgent: byMode("app") }
            : { kind: "delegating", agent: AGENT, asAgent: byMode("app"), onBehalfOf: { initiator: INITIATOR, capabilities: [first, ...rest] } },
        );
      }),
    );
  });
});

describe("a delegating access with no delegated entry", () => {
  test("is a defect the brand forbids: executesAsOf throws rather than show an empty delegation", () => {
    const forged = {
      kind: "user-delegated",
      agentClientId: AGENT,
      initiator: INITIATOR,
      access: { kind: "delegating", delegated: new Map(), app: new Map(), passThrough: new Set() },
      delegation: windowOf(RUN_WINDOW_SEC),
    } as unknown as UserDelegatedAuthority;
    expect(() => executesAsOf(forged)).toThrow("invariant");
  });
});

// ── parseRunAccess, parseRunAuthority ────────────────────────────────────────

/** A serialized access as a mutable wire record, for corrupting one field. */
type WireRecord = Record<string, unknown>;

/** parseRunAuthority's refusal naming the check that failed. */
const corrupt = (reason: AuthorityCorruptReason): AuthorityCorruption => ({ kind: "authority-corrupt", reason });
const wireOf = (access: AdmittedAccess): WireRecord => roundTrip(serializeRunAccess(access)) as WireRecord;

const delegatingAccessArb: fc.Arbitrary<RunAccess> = admittedArb
  .filter(({ authority }) => authority.kind === "user-delegated")
  .map(({ authority }) => authority.access as RunAccess);

describe("a run's access is immutable in fact", () => {
  /** Every collection an access holds, as the mutable views a cast would reach. */
  const collectionsOf = (access: AdmittedAccess): readonly (Map<string, unknown> | Set<string>)[] => [
    access.passThrough as Set<string>,
    ...(access.kind === "unbrokered" ? [] : [access.app as Map<string, unknown>]),
    ...(access.kind === "delegating" ? [access.delegated as unknown as Map<string, unknown>] : []),
  ];

  test("every RunAccess accessOf or parseRunAccess builds is frozen, and its maps and set refuse every mutation", async () => {
    await fc.assert(
      fc.property(admittedArb, ({ authority }) => {
        if (authority.access.kind === "unbrokered") return;
        const parsed = parseRunAccess(roundTrip(serializeRunAccess(authority.access)));
        if (!parsed.ok) throw new Error("expected the round trip to parse");
        for (const access of [authority.access, parsed.value]) {
          expect(Object.isFrozen(access)).toBe(true);
          for (const collection of collectionsOf(access)) {
            const before = [...collection];
            expect(() => (collection instanceof Map ? collection.set("injected:name", undefined) : collection.add("injected:name"))).toThrow();
            const held = collection instanceof Map ? [...collection.keys()][0] : [...collection][0];
            expect(() => collection.delete(held ?? "absent")).toThrow();
            expect(() => collection.clear()).toThrow();
            expect([...collection]).toEqual(before);
          }
        }
      }),
    );
  });
});

describe("parseRunAccess", () => {
  test("parseRunAccess(serialize(a)) = a for every access pass 1 builds, unbrokered included", async () => {
    await fc.assert(
      fc.property(admittedArb, ({ authority }) => {
        expect(parseRunAccess(roundTrip(serializeRunAccess(authority.access)))).toEqual({ ok: true, value: authority.access });
      }),
    );
  });

  test("IN-4: a record whose map key differs from its capability's name is corrupt", async () => {
    await fc.assert(
      fc.property(admittedArb, fc.nat(), ({ authority }, pick) => {
        const wire = wireOf(authority.access);
        const lists = (["app", "delegated"] as const).filter((key) => Array.isArray(wire[key]) && (wire[key] as unknown[]).length > 0);
        const list = lists[pick % Math.max(lists.length, 1)];
        if (list === undefined) return;
        const entries = wire[list] as [string, unknown][];
        const at = pick % entries.length;
        entries[at] = [`${entries[at]![0]}-renamed`, entries[at]![1]];
        expect(parseRunAccess(wire)).toEqual({ ok: false, error: "access-corrupt" });
      }),
    );
  });

  test("a duplicate name, in one map, across maps or with passThrough, is corrupt", async () => {
    await fc.assert(
      fc.property(delegatingAccessArb, (access) => {
        const wire = wireOf(access);
        const delegated = wire["delegated"] as [string, WireRecord][];
        const [name, entry] = delegated[0]!;
        const appEntry = [name, { ...entry, mode: "app" }];
        expect(parseRunAccess({ ...wire, delegated: [...delegated, delegated[0]] })).toEqual({ ok: false, error: "access-corrupt" });
        expect(parseRunAccess({ ...wire, app: [...(wire["app"] as unknown[]), appEntry] })).toEqual({ ok: false, error: "access-corrupt" });
        expect(parseRunAccess({ ...wire, passThrough: [...(wire["passThrough"] as unknown[]), name] })).toEqual({ ok: false, error: "access-corrupt" });
      }),
    );
  });

  test("an empty delegated map, a wrong mode, an unknown mode or resource and a wrong kind are corrupt", async () => {
    await fc.assert(
      fc.property(delegatingAccessArb, (access) => {
        const wire = wireOf(access);
        const delegated = wire["delegated"] as [string, WireRecord][];
        const [name, entry] = delegated[0]!;
        const capability = entry["capability"] as WireRecord;
        const malformed = [
          { ...wire, delegated: [] },
          { ...wire, delegated: [[name, { ...entry, mode: "app" }]] },
          { ...wire, delegated: [[name, { ...entry, mode: "user" }]] },
          { ...wire, delegated: [[name, { ...entry, capability: { ...capability, resource: "files" } }]] },
          { ...wire, kind: "app" },
          { ...wire, kind: "unbrokered" },
          { ...wire, kind: "admin" },
          { ...wire, passThrough: "http" },
          null,
          [],
          "delegating",
        ];
        for (const raw of malformed) expect(parseRunAccess(raw)).toEqual({ ok: false, error: "access-corrupt" });
      }),
      { numRuns: 30 },
    );
  });

  test("a capability name outside the catalog's <namespace>:<operation> grammar is corrupt, though its key matches it", async () => {
    await fc.assert(
      fc.property(admittedArb, fc.constantFrom("no-colon", "MSGRAPH:mail.send", "msgraph:", ":send", "a:b:c", ""), ({ authority }, bad) => {
        const wire = wireOf(authority.access);
        const list = (["app", "delegated"] as const).find((key) => Array.isArray(wire[key]) && (wire[key] as unknown[]).length > 0);
        if (list === undefined) return;
        const [[, entry], ...rest] = wire[list] as [[string, WireRecord], ...[string, WireRecord][]];
        const capability = entry["capability"] as WireRecord;
        const renamed = [bad, { ...entry, capability: { ...capability, name: bad } }];
        expect(parseRunAccess({ ...wire, [list]: [renamed, ...rest] })).toEqual({ ok: false, error: "access-corrupt" });
      }),
    );
  });
});

describe("parseRunAuthority", () => {
  test("parseRunAuthority(serialize(a)) = a for every kind", async () => {
    await fc.assert(
      fc.property(admittedArb, ({ authority }) => {
        expect(parseRunAuthority(roundTrip(serializeRunAuthority(authority)))).toEqual({ ok: true, value: authority });
      }),
    );
  });

  test("a corrupt access is refused naming the access check that failed, never a bare authority-corrupt", async () => {
    await fc.assert(
      fc.property(delegatingAccessArb, (access) => {
        const authorityWire = (accessWire: unknown): WireRecord => ({
          kind: "user-delegated",
          agentClientId: AGENT,
          initiator: { realmSub: "realm-user-1", entra: { oid: USER_OID, tid: TENANT } },
          access: accessWire,
          delegation: { runDeadlineMs: 2_000, custodyExpiresAtMs: 1_000 },
        });
        const wire = wireOf(access);
        expect(parseRunAuthority(authorityWire(wire)).ok).toBe(true);
        const delegated = wire["delegated"] as [string, WireRecord][];
        const [[name, entry], ...rest] = delegated as [[string, WireRecord], ...[string, WireRecord][]];
        const capability = entry["capability"] as WireRecord;
        const permissions = entry["permissions"] as readonly string[];
        const withPermissions = (listed: unknown): unknown => ({ ...wire, delegated: [[name, { ...entry, permissions: listed }], ...rest] });
        const { permissions: _dropped, ...withoutPermissions } = entry;
        const cases: readonly (readonly [unknown, AuthorityCorruptReason])[] = [
          [{ ...wire, delegated: [] }, "access-shape"],
          // ADR-0106: a delegated entry persists its permissions exactly as admission wrote them, canonical.
          [{ ...wire, delegated: [[name, withoutPermissions], ...rest] }, "access-shape"],
          [withPermissions([]), "access-permissions"],
          [withPermissions([...permissions, permissions[0]]), "access-permissions"],
          [withPermissions([...permissions].reverse().concat(permissions.length === 1 ? ["Zz.NotSorted", "Aa.First"] : [])), "access-permissions"],
          [withPermissions([".default"]), "access-permissions"],
          [withPermissions(["offline_access"]), "access-permissions"],
          [{ ...wire, passThrough: [...(wire["passThrough"] as string[]), name] }, "access-name-repeated"],
          [{ ...wire, delegated: [...delegated, delegated[0]] }, "access-name-repeated"],
          [{ ...wire, delegated: [[`${name}-renamed`, entry], ...rest] }, "access-key-mismatch"],
          [{ ...wire, delegated: [["no-colon", { ...entry, capability: { ...capability, name: "no-colon" } }], ...rest] }, "access-capability-name"],
        ];
        for (const [accessWire, reason] of cases) {
          expect(parseRunAuthority(authorityWire(accessWire))).toEqual({ ok: false, error: corrupt(reason) });
          // The contract's parseRunAccess answers the same record with its one closed value.
          expect(parseRunAccess(accessWire)).toEqual({ ok: false, error: "access-corrupt" });
        }
      }),
      { numRuns: 50 },
    );
  });

  test("every authority kind is read: unbrokered, agent, user-app and user-delegated", async () => {
    const kinds = new Set<string>();
    await fc.assert(fc.property(admittedArb, ({ authority }) => void kinds.add(authority.kind)), { numRuns: 300 });
    expect([...kinds].sort()).toEqual(["agent", "unbrokered", "user-app", "user-delegated"]);
  });

  test("an authority over the wrong access kind, a custody expiry beyond the run deadline, a bad initiator or a duplicate name is corrupt", async () => {
    await fc.assert(
      fc.property(admittedArb, admittedArb, ({ authority }, other) => {
        const wire = roundTrip(serializeRunAuthority(authority)) as WireRecord;
        const otherAccess = wireOf(other.authority.access);
        const compatible: Readonly<Record<RunAuthority["kind"], readonly string[]>> = {
          unbrokered: ["unbrokered"],
          agent: ["app"],
          "user-app": ["app"],
          "user-delegated": ["delegating"],
        };
        const swapped = parseRunAuthority({ ...wire, access: otherAccess });
        expect(swapped.ok).toBe(compatible[authority.kind].includes(other.authority.access.kind));
        if (!swapped.ok) expect(swapped.error).toEqual(corrupt("access-kind-mismatch"));
        if (authority.kind === "user-delegated") {
          const { runDeadlineMs } = authority.delegation;
          expect(parseRunAuthority({ ...wire, delegation: { runDeadlineMs, custodyExpiresAtMs: runDeadlineMs + 1 } })).toEqual({ ok: false, error: corrupt("delegation-window") });
        }
        if ("initiator" in wire) {
          const initiator = wire["initiator"] as WireRecord;
          expect(parseRunAuthority({ ...wire, initiator: { ...initiator, entra: { oid: "not-a-guid", tid: TENANT } } })).toEqual({ ok: false, error: corrupt("initiator") });
        }
        const access = wireOf(authority.access);
        const passThrough = access["passThrough"] as string[];
        if (passThrough.length > 0) {
          expect(parseRunAuthority({ ...wire, access: { ...access, passThrough: [...passThrough, passThrough[0]] } })).toEqual({ ok: false, error: corrupt("access-name-repeated") });
        }
        expect(parseRunAuthority({ ...wire, kind: "user-delegated-pending" })).toEqual({ ok: false, error: corrupt("authority-shape") });
        expect(parseRunAuthority(null)).toEqual({ ok: false, error: corrupt("authority-shape") });
      }),
    );
  });

  test("a persisted agent client id parseAgentClientId refuses is corrupt, for every brokered authority kind", async () => {
    const brokered = admittedArb.filter(({ authority }) => authority.kind !== "unbrokered");
    await fc.assert(
      fc.property(brokered, fc.constantFrom<unknown>("", 0, null), ({ authority }, agentClientId) => {
        const wire = roundTrip(serializeRunAuthority(authority)) as WireRecord;
        // A string the brand's parser refuses is the agent client id's refusal; a non-string, the record's shape.
        expect(parseRunAuthority({ ...wire, agentClientId })).toEqual({
          ok: false,
          error: corrupt(typeof agentClientId === "string" ? "agent-client-id" : "authority-shape"),
        });
      }),
    );
  });

  test("a persisted initiator whose realm subject is empty or not a string is corrupt, wherever the initiator sits", async () => {
    const userAuthorities = admittedArb.filter(
      ({ authority }) =>
        authority.kind === "user-app" || authority.kind === "user-delegated" || (authority.kind === "unbrokered" && authority.principal.kind === "user"),
    );
    const withRealmSub = (initiator: unknown, realmSub: unknown): WireRecord => ({ ...(initiator as WireRecord), realmSub });
    await fc.assert(
      fc.property(userAuthorities, fc.constantFrom<unknown>("", 0, null, ["realm-user-1"]), ({ authority }, realmSub) => {
        const wire = roundTrip(serializeRunAuthority(authority)) as WireRecord;
        const principal = wire["principal"] as WireRecord | undefined;
        const corrupted =
          principal === undefined
            ? { ...wire, initiator: withRealmSub(wire["initiator"], realmSub) }
            : { ...wire, principal: { ...principal, initiator: withRealmSub(principal["initiator"], realmSub) } };
        expect(parseRunAuthority(corrupted)).toEqual({
          ok: false,
          error: corrupt(typeof realmSub === "string" ? "initiator" : "authority-shape"),
        });
      }),
    );
  });

  test("an unbrokered user run's persisted initiator with a bad Entra id is corrupt", async () => {
    const userUnbrokered = admittedArb.filter(({ authority }) => authority.kind === "unbrokered" && authority.principal.kind === "user");
    await fc.assert(
      fc.property(userUnbrokered, ({ authority }) => {
        const wire = roundTrip(serializeRunAuthority(authority)) as WireRecord;
        const principal = wire["principal"] as WireRecord;
        const initiator = principal["initiator"] as WireRecord;
        expect(parseRunAuthority({ ...wire, principal: { ...principal, initiator: { ...initiator, entra: { oid: USER_OID, tid: "not-a-guid" } } } })).toEqual({
          ok: false,
          error: corrupt("initiator"),
        });
      }),
    );
  });
});

// ── Binding a run id ─────────────────────────────────────────────────────────

describe("bindAdmission, the binders and delegatedBoundOf", () => {
  const REGISTERED = { id: DAG, team: TEAM };

  test("bindAdmission binds a decided plan to the admitted run id and hands a pending plan on whole", async () => {
    await fc.assert(
      fc.property(admittedArb, ({ authority }) => {
        if (authority.kind === "user-delegated") {
          const pending: PendingPlan = {
            kind: "user-delegated-pending",
            agentClientId: authority.agentClientId,
            initiator: authority.initiator,
            access: authority.access,
            grant: {} as PendingPlan["grant"],
          };
          const admitted = admittedWith(REGISTERED, RUN, pending);
          const bound = bindAdmission(admitted);
          expect(bound.kind).toBe("pending");
          if (bound.kind === "pending") expect(bound.admitted).toBe(admitted);
          return;
        }
        const bound = bindAdmission(admittedOf(REGISTERED, RUN, authority));
        if (bound.kind !== "bound") throw new Error("a decided plan binds");
        expect([bound.bound.runId, bound.bound.authority]).toEqual([RUN, authority]);
      }),
    );
  });

  test("boundFromEstablishment binds the pending plan's agent, initiator and access under the window it opens from its own inputs, and leaves the grant behind", async () => {
    await fc.assert(
      fc.property(pendingArb, fc.integer({ min: 1, max: 86_400 }), (pending, runSec) => {
        const bound = boundFromEstablishment(admittedWith(REGISTERED, RUN, pending), T0, durationOfSeconds(runSec), CUSTODY_MAX);
        expect<object>(bound).toEqual({ runId: RUN, authority: delegatedAuthorityOf(pending, runSec) });
        // INV-8, read off the inputs: the deadline is T0 plus the span, the custody expiry the leg's cap from T0, never past it.
        const { runDeadlineMs, custodyExpiresAtMs } = bound.authority.delegation;
        expect(runDeadlineMs).toBe(epochMsOf(T0 + runSec * 1000));
        expect(custodyExpiresAtMs).toBe(epochMsOf(Math.min(T0 + CUSTODY_MAX * 1000, runDeadlineMs)));
        expect(Object.keys(bound).sort()).toEqual(["authority", "runId"]);
        expect(Object.keys(bound.authority).sort()).toEqual(["access", "agentClientId", "delegation", "initiator", "kind"]);
      }),
    );
  });

  test("boundFromRenewal keeps the run id, every authority field and the deadline, re-deriving only the custody expiry from the renewal instant", async () => {
    await fc.assert(
      fc.property(pendingArb, fc.integer({ min: 1, max: 86_400 }), fc.integer({ min: 0, max: 86_400_000 }), (pending, runSec, elapsedMs) => {
        const bound = boundFromEstablishment(admittedWith(REGISTERED, RUN, pending), T0, durationOfSeconds(runSec), CUSTODY_MAX);
        const nowMs = epochMsOf(T0 + elapsedMs);
        const renewed = boundFromRenewal(bound, nowMs, CUSTODY_MAX);
        const { runDeadlineMs } = bound.authority.delegation;
        expect<object>(renewed).toEqual({
          runId: bound.runId,
          authority: { ...bound.authority, delegation: { runDeadlineMs, custodyExpiresAtMs: Math.min(nowMs + CUSTODY_MAX * 1000, runDeadlineMs) } },
        });
        const { delegation: _was, ...kept } = bound.authority;
        const { delegation: _now, ...still } = renewed.authority;
        expect(still).toEqual(kept);
        expect(renewed.authority.access).toBe(bound.authority.access);
      }),
    );
  });

  test("IN-6: boundFromRecord(record).runId is the record's own run id; delegatedBoundOf is Ok iff the authority is user-delegated", async () => {
    await fc.assert(
      fc.property(admittedArb, fc.stringMatching(/^[a-z0-9-]{1,12}$/), ({ authority }, id) => {
        const record = recordedAs({ runId: runId(`r-${id}`), dagId: DAG, ownerTeam: TEAM, authority });
        const bound = boundFromRecord(record);
        expect(bound.runId).toBe(record.runId);
        expect(bound.authority).toBe(authority);
        const delegated = delegatedBoundOf(record);
        if (authority.kind !== "user-delegated") {
          expect(delegated).toEqual({ ok: false, error: { kind: "record-not-delegated" } });
          return;
        }
        if (!delegated.ok) throw new Error("a user-delegated record binds");
        expect(delegated.value.runId).toBe(record.runId);
        expect(delegated.value.authority).toBe(authority);
      }),
    );
  });
});

// ── routeRequirement ─────────────────────────────────────────────────────────

describe("routeRequirement", () => {
  test("app or delegated exactly for an admitted name, refused-not-admitted for a brokered-namespace name outside the access, pass-through otherwise", async () => {
    await fc.assert(
      fc.property(admittedArb.filter(({ brokered }) => brokered), fc.constantFrom(...ALL_NAMES, "msgraph:other", "MSGRAPH:mail.send", "x"), ({ raw, authority }, name) => {
        if (authority.kind === "unbrokered") return;
        const route = routeRequirement(authority.access, brokeredNamespacesOf(catalogOf(raw)), name);
        const app = authority.access.app.get(name);
        const delegated = authority.access.kind === "delegating" ? authority.access.delegated.get(name) : undefined;
        if (app !== undefined) expect(route).toEqual({ kind: "app", capability: app.capability });
        else if (delegated !== undefined) {
          expect(route).toEqual({ kind: "delegated", capability: delegated.capability, permissions: delegated.permissions });
          // The route carries the catalog entry's permissions, canonical: the raw names sorted, without repeats.
          expect<readonly string[]>([...delegated.permissions]).toEqual(admittedPermissionsOf(raw[name]) ?? []);
        }
        else if (name.toLowerCase().startsWith("msgraph:") || name.startsWith("dynamics:") || (namespaceOf(name) !== undefined && namespacesOf(raw).has(namespaceOf(name)!))) {
          expect(route).toEqual({ kind: "refused-not-admitted", capability: name });
        } else expect(route).toEqual({ kind: "pass-through" });
        if (authority.access.kind === "app") expect(route.kind).not.toBe("delegated");
      }),
    );
  });
});

// ── checkAdmittedAuthority (AD-12, IN-22) ────────────────────────────────────

type Drift = {
  readonly then: RawCatalog;
  readonly now: RawCatalog;
  readonly thenBrokered: boolean;
  readonly nowBrokered: boolean;
  readonly admitted: readonly RawCapabilityRequirement[];
  readonly extras: readonly RawCapabilityRequirement[];
};

const driftArb: fc.Arbitrary<Drift> = fc
  .record({
    then: rawCatalogArb,
    now: rawCatalogArb,
    thenBrokered: fc.boolean(),
    nowBrokered: fc.boolean(),
    picks: fc.array(fc.nat(), { maxLength: 8 }),
    extraPicks: fc.array(fc.constantFrom(...ALL_NAMES), { maxLength: 3 }),
  })
  .map(({ then, now, thenBrokered, nowBrokered, picks, extraPicks }) => {
    const admissible = ALL_NAMES.filter((name) => !thenBrokered || classOf(then, name) !== "unknown");
    const admittedNames = picks.map((p) => admissible[p % admissible.length]!);
    const admitted = requirementsFrom(admittedNames);
    const extras = extraPicks
      .filter((name) => !admittedNames.includes(name))
      .map((capability, i) => ({ nodeId: nodeId(`extra${i}`), capability }));
    return { then, now, thenBrokered, nowBrokered, admitted, extras };
  });

/** AD-12 read off the two raw catalogs: what changed for each admitted name, sorted by capability. */
/** The model of a grant's drift: mode-changed; else, delegated both then and now, permissions-changed when the canonical lists differ (ADR-0106). */
const grantChangesOf = (name: string, was: RawEntry, current: RawEntry): AuthorityChange[] => {
  if (current.authority !== was.authority) return [{ capability: name, change: "mode-changed" }];
  if (was.authority !== "delegated" || current.authority !== "delegated") return [];
  const [from, to] = [unwrap(parseDelegatedPermissions(was.permissions)), unwrap(parseDelegatedPermissions(current.permissions))];
  return admittedPermissionsOf(was)?.join(" ") === admittedPermissionsOf(current)?.join(" ") ? [] : [{ capability: name, change: "permissions-changed", from, to }];
};

const expectedChanges = (d: Drift): AuthorityChange[] =>
  uniqueSorted(d.admitted.map(({ capability }) => capability)).flatMap((name): AuthorityChange[] => {
    const was = d.thenBrokered ? d.then[name] : undefined;
    const is: NameClass = d.nowBrokered ? classOf(d.now, name) : "not-brokered";
    if (was === undefined) return is === "not-brokered" ? [] : [{ capability: name, change: "newly-brokered" }];
    const current = d.now[name];
    if (is !== "brokered" || current === undefined) return [{ capability: name, change: "removed" }];
    return [
      ...grantChangesOf(name, was, current),
      ...(current.resource === was.resource ? [] : [{ capability: name, change: "resource-changed" as const, from: was.resource, to: current.resource }]),
    ];
  });

describe("checkAdmittedAuthority (AD-12)", () => {
  test("FR-026, AS-042: Ok iff every requirement classifies as at admission; each change kind exactly in its case, sorted, never for a name neither admitted nor passed through", async () => {
    await fc.assert(
      fc.property(driftArb, (d) => {
        const authority = admitUnder(d.then, d.thenBrokered, "agent-id", d.admitted, "user");
        const now = brokeringOf(d.nowBrokered ? ISSUER : undefined, legsFor("delegating", "agent-id"), catalogOf(d.now));
        const actual = checkAdmittedAuthority(authority.access, now, [...d.admitted, ...d.extras]);
        const [first, ...rest] = expectedChanges(d);
        expect(actual).toEqual(first === undefined ? { ok: true, value: undefined } : { ok: false, error: { kind: "authority-changed", changes: [first, ...rest] } });
      }),
      { numRuns: 500 },
    );
  });

  test("an unbrokered run under a brokered host is newly-brokered exactly for its brokered-namespace names; a brokered run under an unbrokered host is removed for every map name", async () => {
    await fc.assert(
      fc.property(driftArb, (d) => {
        const unbrokeredRun = admitUnder(d.then, false, "agent-id", d.admitted, "agent");
        const brokeredNow = brokeringOf(ISSUER, legsFor("delegating", "agent-id"), catalogOf(d.now));
        const names = uniqueSorted(d.admitted.map(({ capability }) => capability));
        const newly = checkAdmittedAuthority(unbrokeredRun.access, brokeredNow, d.admitted);
        const brokeredNames = names.filter((name) => classOf(d.now, name) !== "not-brokered");
        const changesOf = (result: typeof newly): AuthorityChange[] => (result.ok ? [] : [...result.error.changes]);
        expect(changesOf(newly)).toEqual(brokeredNames.map((capability): AuthorityChange => ({ capability, change: "newly-brokered" })));

        const brokeredRun = admitUnder(d.then, true, "agent-id", d.admitted.filter(({ capability }) => classOf(d.then, capability) !== "unknown"), "agent");
        const removed = checkAdmittedAuthority(brokeredRun.access, { kind: "unbrokered" }, d.admitted);
        const mapNames = names.filter((name) => Object.hasOwn(d.then, name));
        expect(changesOf(removed)).toEqual(mapNames.map((capability): AuthorityChange => ({ capability, change: "removed" })));
      }),
    );
  });
});

// ── planReauthorization (AD-13) ──────────────────────────────────────────────

/** Another realm user: the initiator's Entra principal, or another oid too; either way the realm subject decides. */
type OtherRealmUser = "user-other-sub" | "user-other-sub-and-oid";
type ReauthIdentity = "user" | "admin" | "team" | "user-other-oid" | "user-other-tid" | OtherRealmUser;

const OTHER_SUB = realmSubjectOf("realm-user-2");

const reauthIdentityOf = (choice: ReauthIdentity): RunAuthorityIdentity => {
  if (choice === "user-other-sub") return { kind: "user", sub: OTHER_SUB, azp: "fugue-portal", entra: principal(USER_OID, TENANT) };
  if (choice === "user-other-sub-and-oid") return { kind: "user", sub: OTHER_SUB, azp: "fugue-portal", entra: principal(OTHER_OID, TENANT) };
  return identityOf(choice);
};

/** The field planReauthorization names for `choice`: identity for a non-user or another realm user, then oid, then tid. */
const reauthMismatchOf = (choice: ReauthIdentity): "identity" | "oid" | "tid" | undefined => {
  if (choice === "admin" || choice === "team" || choice === "user-other-sub" || choice === "user-other-sub-and-oid") return "identity";
  if (choice === "user-other-oid") return "oid";
  return choice === "user-other-tid" ? "tid" : undefined;
};
type ReauthLegs = LegState | "agent-removed";

type Reauth = {
  readonly model: Model;
  readonly identity: ReauthIdentity;
  readonly legs: ReauthLegs;
  readonly elapsedMs: number;
  readonly header: HeaderChoice;
};

const reauthArb: fc.Arbitrary<Reauth> = fc.record({
  model: fc.constantFrom(...MODELS),
  identity: fc.constantFrom<ReauthIdentity>("user", "admin", "team", "user-other-oid", "user-other-tid", "user-other-sub", "user-other-sub-and-oid"),
  legs: fc.constantFrom<ReauthLegs>("delegating", "delegation-dark", "entra-dark", "agent-removed"),
  elapsedMs: fc.oneof(fc.integer({ min: 0, max: RUN_WINDOW_SEC * 1000 + 5000 }), fc.integer({ min: RUN_WINDOW_SEC * 1000 - 1500, max: RUN_WINDOW_SEC * 1000 })),
  header: fc.constantFrom(...HEADER_CHOICES),
});

const DELEGATED_RAW: RawCatalog = {
  "msgraph:files.read": { authority: "delegated", resource: "graph", permissions: ["User.Read"] },
  "msgraph:mail.send": { authority: "app", resource: "graph" },
};
const DELEGATED_REQUIREMENTS = requirementsFrom(["msgraph:files.read", "msgraph:mail.send", "http"]);

/** A user-delegated run established at T0, with the pass-1 step it was admitted from. */
const establishedOf = (model: Model) => {
  const step = unwrap(
    planRunAuthority({
      dagId: DAG,
      identity: USER,
      agent: { kind: "mapped", agentClientId: AGENT },
      requirements: DELEGATED_REQUIREMENTS,
      brokering: brokeringOf(ISSUER, legsFor("delegating", model), catalogOf(DELEGATED_RAW)),
      header: { kind: "present", token: redactSecret("run-start-token") },
    }),
  );
  if (step.kind !== "verify-delegated") throw new Error("expected a verify step");
  const authority = delegatedAuthorityOf(verified(step));
  return { step, bound: boundAs(RUN, authority), authority };
};

const reauthLegsOf = (r: Reauth): AuthorityLegs => (r.legs === "agent-removed" ? legsWithoutAgent(r.model) : legsFor(r.legs, r.model));

describe("planReauthorization (AD-13)", () => {
  test("AS-041, FR-027: each static refusal in its declared order, else the verify step with pass 1's expectation for the recorded agent", async () => {
    await fc.assert(
      fc.property(reauthArb, (r) => {
        const { step, bound, authority } = establishedOf(r.model);
        const token = redactSecret("reauthorization-token");
        const nowMs = epochMsOf(T0 + r.elapsedMs);
        const actual = planReauthorization(bound, reauthIdentityOf(r.identity), headerOf(r.header, token), reauthLegsOf(r), nowMs);
        const mismatch = reauthMismatchOf(r.identity);
        const open = reauthorizationOpen(authority.delegation, nowMs);
        if (mismatch !== undefined) return void expect(actual).toEqual({ ok: false, error: { kind: "reauthorization-initiator-mismatch", field: mismatch } });
        if (!open) return void expect(actual).toEqual({ ok: false, error: { kind: "reauthorization-window-closed" } });
        if (r.legs === "entra-dark" || r.legs === "delegation-dark") {
          return void expect(actual).toEqual({ ok: false, error: { kind: "delegation-unconfigured", missing: MISSING[r.legs] } });
        }
        if (r.legs === "agent-removed") return void expect(actual).toEqual({ ok: false, error: { kind: "reauthorization-agent-unmapped" } });
        if (r.header === "absent") return void expect(actual).toEqual({ ok: false, error: { kind: "reauthorization-token-required", audience: audienceFor(r.model) } });
        if (r.header === "malformed") return void expect(actual).toEqual({ ok: false, error: { kind: "delegated-token-invalid", reason: "malformed" } });
        const plan = unwrap(actual);
        expect(plan.kind).toBe("verify");
        expect(plan.step.kind).toBe("verify-delegated");
        expect(plan.step.token).toBe(token);
        expect(plan.step.expect).toEqual(step.expect);
        expect(plan.step.pending).toEqual({ agentClientId: AGENT, initiator: INITIATOR, access: authority.access });
      }),
      { numRuns: 400 },
    );
  });

  test("AS-041: another realm user is refused field identity, whatever Entra principal it presents", () => {
    for (const model of MODELS) {
      const { bound } = establishedOf(model);
      for (const choice of ["user-other-sub", "user-other-sub-and-oid"] as const) {
        const actual = planReauthorization(bound, reauthIdentityOf(choice), { kind: "present", token: redactSecret("again") }, legsFor("delegating", model), NOW);
        expect(actual).toEqual({ ok: false, error: { kind: "reauthorization-initiator-mismatch", field: "identity" } });
      }
    }
  });

  test("the re-authorization step is one pass 2 consumes unchanged", () => {
    for (const model of MODELS) {
      const { bound, authority } = establishedOf(model);
      const plan = unwrap(planReauthorization(bound, USER, { kind: "present", token: redactSecret("again") }, legsFor("delegating", model), NOW));
      const pending = unwrap(admitDelegatedPresentation(plan.step, { kind: "signature-verified", claims: claimsFor(plan.step.expect) }, NOW));
      expect({ agentClientId: pending.agentClientId, initiator: pending.initiator, access: pending.access }).toEqual({
        agentClientId: authority.agentClientId,
        initiator: authority.initiator,
        access: authority.access,
      });
    }
  });
});

// ── requirementsOf ───────────────────────────────────────────────────────────

describe("requirementsOf", () => {
  test("the runtime inventory's requirements, outer nodes then each map's children, as the inventory gives them", () => {
    const dag = {
      nodes: [
        { id: nodeId("fetch"), kind: "fetch", requires: ["http", "msgraph:mail.send"] },
        { id: nodeId("fan"), kind: "map", requires: [], mapping: { child: { nodes: [{ id: nodeId("child"), kind: "fetch", requires: ["msgraph:sites.read"] }] } } },
        { id: nodeId("pure"), kind: "transform", requires: [] },
      ],
    } as unknown as Pick<DagDef, "nodes">;
    expect(requirementsOf(dag)).toEqual([
      { nodeId: nodeId("fetch"), capability: "http" },
      { nodeId: nodeId("fetch"), capability: "msgraph:mail.send" },
      { nodeId: nodeId("child"), capability: "msgraph:sites.read" },
    ]);
  });
});
