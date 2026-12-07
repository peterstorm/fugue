/**
 * Delegated-run values built through production's own doors, never forged.
 *
 * Each branded value a delegated run carries has one builder in production;
 * these fixtures go through it, so a field or an invariant a builder gains
 * reaches every row at once and an invalid fixture fails at construction:
 *
 *   - DelegatingEntraLeg: the host env (identity-deployment-env.ts) through
 *     parseHostConfig, planAuthorityLegs and delegationOf, as the host boots
 *     it; its CustodyKeyring is parseCustodyKeyring's.
 *   - DelegatingAccess / AppAccess: classifyCapabilities, then accessOf.
 *   - PendingPlan and its VerifiedDelegationGrant: pass 1 (planRunAuthority)
 *     yields the verify-delegated step for the presented token, and pass 2
 *     (admitDelegatedPresentation) admits a signature-verified claim set the
 *     step's expectation accepts. Only the signature check, the shell's, is
 *     stood in for.
 *   - BoundAuthority<UserDelegatedAuthority> and CustodyBinding:
 *     boundAuthorityOf over a parsed DelegationWindow, then custodyBindingOf.
 */

import { dagId as dagIdOf, nodeId, type Result, type RunId } from "@fuguejs/framework";
import { parseAgentClientId, type AgentClientId, type AuthIdentity, type Team } from "../../domain/auth.js";
import { delegationOf } from "../../domain/authority-legs.js";
import { classifyCapabilities, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { createCustodyCipher } from "../../adapters/custody-cipher.js";
import type { CustodyBinding, DelegatedAudienceAnswer, HeldFor, Reestablished, SealedFor } from "../../domain/delegated-custody-contract.js";
import { custodyBindingOf, parseDelegationWindow } from "../../domain/delegated-custody.js";
import { parseCustodyKeyring } from "../../domain/custody-keyring.js";
import { MS_PER_SECOND } from "../../domain/duration.js";
import { parseEntraClientId, parseEntraObjectId, parseEntraTenantId } from "../../domain/entra-guid.js";
import { issuerFor } from "../../domain/entra-user-token.js";
import { parseRealmSubject } from "../../domain/jwt-validation.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import { boundAuthorityOf } from "../../domain/bound-authority.js";
import { accessOf, admitDelegatedPresentation, planRunAuthority, type Unbranded } from "../../domain/run-authority.js";
import type {
  AppAccess,
  BoundAuthority,
  CapabilityCatalog,
  CustodyKeyring,
  DelegatingAccess,
  DelegatingEntraLeg,
  DelegationWindow,
  EntraClientId,
  EpochMs,
  EntraObjectId,
  EntraTenantId,
  Initiator,
  PendingPlan,
  RawCapabilityRequirement,
  RealmSubject,
  RunAccess,
  UserDelegatedAuthority,
} from "../../domain/run-authority-contract.js";
import { BASE_ENV, DELEGATION_ENV, deploymentEnv, legsOf } from "./identity-deployment-env.js";

/** The HITL run TTL every fixture deployment runs under: the largest custody max a leg here may take. */
export const FIXTURE_RUN_TTL_SEC = 604_800;

/** The DAG a fixture deployment maps its agent to. */
const FIXTURE_DAG = "delegation-fixture-dag";

/** A fixture's Ok, or the row fails naming what refused. */
export const required = <T, E>(result: Result<T, E>, what: string): T => {
  if (!result.ok) throw new Error(`fixture ${what} refused: ${JSON.stringify(result.error)}`);
  return result.value;
};

// ── Identifiers, through their parsers ───────────────────────────────────────

export const agentOf = (raw: string): AgentClientId => required(parseAgentClientId(raw), "agent client id");
export const entraClientOf = (raw: string): EntraClientId => required(parseEntraClientId(raw), "Entra client id");
export const entraTenantOf = (raw: string): EntraTenantId => required(parseEntraTenantId(raw), "Entra tenant id");
export const entraObjectOf = (raw: string): EntraObjectId => required(parseEntraObjectId(raw), "Entra object id");
export const realmSubjectOf = (raw: string): RealmSubject => required(parseRealmSubject(raw), "realm subject");

/** A run's initiator: their realm subject and Entra principal (object id in a tenant). */
export const initiatorOf = (realmSub: string, oid: string, tid: string): Initiator => ({
  realmSub: realmSubjectOf(realmSub),
  entra: { oid: entraObjectOf(oid), tid: entraTenantOf(tid) },
});

/** A realm user's authenticated identity, as the realm JWT middleware builds one. */
export type UserIdentity = Extract<AuthIdentity, { readonly kind: "user" }>;

/** `initiator` authenticated through `azp`, allowed to run the DAGs of the teams `canRunDag` admits (every team by default). */
export const userIdentityOf = (
  initiator: Initiator,
  options: { readonly azp?: string; readonly canRunDag?: (dagTeam: Team) => boolean } = {},
): UserIdentity => ({
  kind: "user",
  sub: initiator.realmSub,
  azp: options.azp ?? "fixture-frontend",
  entra: initiator.entra,
  canRunDag: options.canRunDag ?? (() => true),
});

// ── The deployment ───────────────────────────────────────────────────────────

/** Who a delegating deployment maps: one agent, its Entra app identity in one tenant, and the custody max. */
export type DelegationTopology = {
  readonly agent: AgentClientId;
  readonly agentEntra: EntraClientId;
  readonly entraTenant: EntraTenantId;
  /** DELEGATED_CUSTODY_MAX_SEC: whole seconds, at most FIXTURE_RUN_TTL_SEC. */
  readonly maxSec: number;
};

/** The delegating Entra leg a host over this topology boots with (app-registration model). */
export const delegatingLegOf = ({ agent, agentEntra, entraTenant, maxSec }: DelegationTopology): DelegatingEntraLeg => {
  const env = deploymentEnv(
    {
      agentClientMap: { [FIXTURE_DAG]: agent },
      entra: { tenant: entraTenant, model: "app-registration", agentIdentities: { [agent]: agentEntra } },
    },
    { ...DELEGATION_ENV, DELEGATED_CUSTODY_MAX_SEC: String(maxSec), HITL_RUN_TTL_SEC: String(FIXTURE_RUN_TTL_SEC) },
  );
  const delegation = delegationOf(legsOf(env, undefined).entra);
  if (delegation.kind !== "delegating") throw new Error(`fixture leg does not delegate: missing ${delegation.missing.join(", ")}`);
  return delegation.leg;
};

/** The audience answer naming `audience` on `leg`: the audience with the leg's tenant and delegated scope, as the wiring's delegatedAudience answers it. */
export const audienceAnswerOf = (leg: Pick<DelegatingEntraLeg, "directory" | "delegation">, audience: EntraClientId): DelegatedAudienceAnswer => ({
  kind: "audience",
  audience,
  tenant: leg.directory.tenant,
  scope: leg.delegation.scope,
});

/** A fresh one-key keyring, as DELEGATED_CUSTODY_KEYS parses. */
export const custodyKeyringOf = (): CustodyKeyring =>
  required(
    parseCustodyKeyring({ active: "k1", keys: { k1: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64") } }),
    "custody keyring",
  );

// ── Access ───────────────────────────────────────────────────────────────────

/** The access admission gives `requirements` under `catalog`. */
export const accessFor = (catalog: CapabilityCatalog, requirements: readonly RawCapabilityRequirement[]): RunAccess =>
  accessOf(required(classifyCapabilities(catalog, requirements), "classification"));

/** Delegating access: `requirements` include a delegated capability of `catalog`. */
export const delegatingAccessFor = (catalog: CapabilityCatalog, requirements: readonly RawCapabilityRequirement[]): DelegatingAccess => {
  const access = accessFor(catalog, requirements);
  if (access.kind !== "delegating") throw new Error(`fixture access is ${access.kind}, not delegating`);
  return access;
};

/** App access: no requirement of `requirements` is delegated under `catalog`. */
export const appAccessFor = (catalog: CapabilityCatalog, requirements: readonly RawCapabilityRequirement[]): AppAccess => {
  const access = accessFor(catalog, requirements);
  if (access.kind !== "app") throw new Error(`fixture access is ${access.kind}, not app`);
  return access;
};

/** App access to nothing: an agent run whose DAG requires no capability. */
export const NO_APP_ACCESS: AppAccess = appAccessFor(required(parseCapabilityCatalog({}), "empty catalog"), []);

// ── Admission of a delegated run ─────────────────────────────────────────────

/** A user's delegated presentation for a run of `agent` needing `requirements`. */
export type DelegatedPresentation = {
  readonly leg: DelegatingEntraLeg;
  readonly catalog: CapabilityCatalog;
  readonly requirements: readonly RawCapabilityRequirement[];
  readonly agent: AgentClientId;
  readonly initiator: Initiator;
  /** The presented Entra user token's bytes. */
  readonly token: string;
  /** The token's `exp`, as an instant. */
  readonly expiresAtMs: EpochMs;
  /** The instant pass 2 judges the token at; before `expiresAtMs` (pass 2 refuses an expired token). */
  readonly admittedAtMs: EpochMs;
};

/**
 * The pending plan admission answers for `presentation`: pass 1 over the
 * presented token, then pass 2 over the claims a valid token of the tenant
 * carries for the step's expectation (version, issuer, tenant, audience, the
 * first allowed client, the delegated scope, the initiator's object id).
 */
export const pendingPlanOf = (presentation: DelegatedPresentation): PendingPlan => {
  const { leg, catalog, requirements, agent, initiator, token, expiresAtMs, admittedAtMs } = presentation;
  const planned = required(
    planRunAuthority({
      dagId: dagIdOf(FIXTURE_DAG),
      identity: { kind: "user", sub: initiator.realmSub, azp: "fixture-frontend", entra: initiator.entra },
      agent: { kind: "mapped", agentClientId: agent },
      requirements,
      brokering: { kind: "brokered", catalog, entra: leg },
      header: { kind: "present", token: redactSecret(token) },
    }),
    "pass 1",
  );
  if (planned.kind !== "verify-delegated") throw new Error(`fixture pass 1 decided ${planned.plan.kind}, not a verify-delegated step`);
  const { expect: expectation } = planned;
  const [client] = expectation.clients;
  const claims = {
    ver: "2.0",
    iss: issuerFor(expectation.tenant),
    tid: expectation.tenant,
    oid: initiator.entra.oid,
    aud: expectation.audience,
    azp: client,
    scp: expectation.scope,
    nbf: admittedAtMs / MS_PER_SECOND,
    exp: expiresAtMs / MS_PER_SECOND,
  };
  return required(admitDelegatedPresentation(planned, { kind: "signature-verified", claims }, admittedAtMs), "pass 2");
};

// ── A delegated run's bound authority and its custody binding ────────────────

/** A delegation window as the run store parses one: `custodyExpiresAtMs` at most `runDeadlineMs`. */
export const delegationWindowAt = (runDeadlineMs: EpochMs, custodyExpiresAtMs: EpochMs = runDeadlineMs): DelegationWindow =>
  required(parseDelegationWindow({ runDeadlineMs, custodyExpiresAtMs }), "delegation window");

/** A delegated run's authority, bound to `runId`: what establishment or a parsed record yields. */
export type DelegatedRunSpec = {
  readonly runId: RunId;
  readonly agent: AgentClientId;
  readonly initiator: Initiator;
  readonly access: DelegatingAccess;
  readonly delegation: DelegationWindow;
};

export const userDelegatedBound = ({ runId, agent, initiator, access, delegation }: DelegatedRunSpec): BoundAuthority<UserDelegatedAuthority> =>
  boundAuthorityOf({ runId, authority: { kind: "user-delegated", agentClientId: agent, initiator, access, delegation } });

/** The one capability a fixture binding's run is delegated, when a row needs none of its own. */
const SITES_READ: RawCapabilityRequirement = { nodeId: nodeId("read-sites"), capability: "msgraph:sites.read" };

const SITES_ACCESS: DelegatingAccess = delegatingAccessFor(
  required(parseCapabilityCatalog({ [SITES_READ.capability]: { authority: "delegated", resource: "graph", permissions: ["Sites.Read.All"] } }), "catalog"),
  [SITES_READ],
);

/** The Entra leg a host with no ENTRA_* key boots with: dark, both keys missing. A row that never reads the leg passes it. */
export const DARK_ENTRA_LEG = legsOf(BASE_ENV, undefined).entra;

// ── Sealed custody ───────────────────────────────────────────────────────────

const FIXTURE_CIPHER = createCustodyCipher(custodyKeyringOf());

/** CustodyCipher.seal of `secret` under `binding`: a real SealedFor, its AAD the binding. */
export const sealedUnder = (binding: CustodyBinding, secret = "fixture-refresh"): Promise<SealedFor> =>
  FIXTURE_CIPHER.seal(binding, redactSecret(secret));

/**
 * A Reestablished holding `sealed` for `bound`, as planReauthorizedRecord
 * takes it. Production builds one only in reestablishDelegation, after the
 * exchange and LC-1's guarded transition; the planner's refusal rows need
 * ones no owner builds (another run, a moved deadline, custody sealed under
 * another binding, a closed window), so this is the one forge of it, typed on
 * the unbranded shapes so a field either contract type gains fails here.
 */
export const reestablishedHolding = (bound: BoundAuthority<UserDelegatedAuthority>, sealed: SealedFor): Reestablished =>
  brandReestablished({ bound, held: brandHeld({ kind: "held", sealed }) });

const brandHeld = (held: Unbranded<HeldFor>): HeldFor => held as HeldFor;
const brandReestablished = (reestablished: Unbranded<Reestablished>): Reestablished => reestablished as Reestablished;

/** custodyBindingOf a delegated run of `agent` for `initiator`, its custody expiring at `expiresAtMs` (the run deadline too). */
export const custodyBindingFor = (spec: {
  readonly runId: RunId;
  readonly agent: AgentClientId;
  readonly initiator: Initiator;
  readonly expiresAtMs: EpochMs;
}): CustodyBinding =>
  custodyBindingOf(userDelegatedBound({ ...spec, access: SITES_ACCESS, delegation: delegationWindowAt(spec.expiresAtMs) }));
