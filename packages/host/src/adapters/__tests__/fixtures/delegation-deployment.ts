/**
 * A delegating deployment and the pending plans it admits, each value built
 * through the production function that is its only builder, so a fixture
 * cannot drift from the invariants those functions enforce:
 *
 *   - the delegating Entra leg (its directory, custody keyring, custody cap,
 *     client apps and scope): host env through parseHostConfig, then
 *     planAuthorityLegs, then delegationOf;
 *   - an admitted delegated capability: the deployment's catalog through the
 *     kit's admittedCapabilityIn (classifyCapability, then admittedCapabilityOf);
 *   - a pending plan (its initiator, its delegating access in admission order
 *     and its verified grant): planRunAuthority over the deployment's
 *     brokering, then admitDelegatedPresentation over claims the expectation
 *     accepts, as a token whose signature verified would carry them;
 *   - an admitted run: admittedRunOf, the adapter suites' one way to an
 *     AdmittedRun. admitRunAuthority, the brand's production builder, is the
 *     async shell around the two passes this module runs, so admittedRunOf
 *     goes through the host's one test-side brand instead (admittedWith in
 *     domain/__tests__/fixtures/admitted-run.ts, typed over Unbranded<AdmittedRun>):
 *     no adapter suite forges the brand itself.
 */

import { dagId as dagIdOf, nodeId, runId as runIdOf, type RunId } from "@fuguejs/framework";
import { admittedWith } from "../../../domain/__tests__/fixtures/admitted-run.js";
import { canonicalTeam, type AgentClientId } from "../../../domain/auth.js";
import { brokeringOf, delegationOf, planAuthorityLegs } from "../../../domain/authority-legs.js";
import { delegableOf, parseCapabilityCatalog } from "../../../domain/capability-catalog.js";
import { parseHostConfig } from "../../../domain/config.js";
import { parseEntraObjectId, parseEntraTenantId } from "../../../domain/entra-guid.js";
import { issuerFor } from "../../../domain/entra-user-token.js";
import { epochMsOf } from "../../../domain/duration.js";
import { redactSecret } from "../../../domain/redacted-secret.js";
import type { RegisteredDag } from "../../../domain/registry.js";
import { admitDelegatedPresentation, planRunAuthority } from "../../../domain/run-authority.js";
import type {
  AdmittedCapability,
  AdmittedRun,
  BrokeringNow,
  CapabilityCatalog,
  CapabilityResource,
  DelegatingEntraLeg,
  PendingPlan,
  RealmSubject,
  RunAuthorityPlan,
  VerifiedDelegationGrant,
} from "../../../domain/run-authority-contract.js";
import type { EpochMs, NonEmptyArray } from "../../../domain/primitives.js";
import { admittedCapabilityIn, unwrap } from "./capability-authority-kit.js";
import { freshCustodyKey } from "./custody-keyring.js";

const ISSUER = "https://realm.fixture.test/realms/fugue";
const CLIENT_APP = "22222222-2222-4222-8222-222222222222";
const SCOPE = "access_as_user";
/** The one DAG the deployment maps to its agent. */
const FIXTURE_DAG = "fixture-dag";
/** The minimum host env parseHostConfig accepts: no Entra, Keycloak or delegation key set. A suite composing its own deployment's env spreads it first. */
export const BARE_HOST_ENV = {
  DAGS_REPO_URL: "https://example.com/dags.git",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "0123456789abcdef-admin-token",
  ANTHROPIC_API_KEY: "sk-ant-test",
};

/** The one delegated permission the fixture catalogs a capability with when its spec names only a resource (ADR-0106). */
export const PERMISSION_OF: { readonly [R in CapabilityResource]: string } = { graph: "User.Read", dynamics: "user_impersonation" };

/**
 * A delegated capability as a deployment spec names it: its resource
 * (cataloged with PERMISSION_OF, or a built-in capability's standard
 * permissions, ADR-0109), or its resource and permissions.
 */
export type DelegatedSpec = CapabilityResource | { readonly resource: CapabilityResource; readonly permissions: NonEmptyArray<string> };

const catalogEntryOf = (name: string, spec: DelegatedSpec) =>
  typeof spec === "string"
    ? { authority: "delegated", resource: spec, permissions: delegableOf(name)?.standard ?? [PERMISSION_OF[spec]] }
    : { authority: "delegated", resource: spec.resource, permissions: spec.permissions };

export type DelegationDeploymentSpec = {
  /** The Entra tenant every identity and user belongs to. */
  readonly tenant: string;
  /** The one agent client and its own app registration. */
  readonly agent: AgentClientId;
  readonly agentApp: string;
  /** DELEGATED_CUSTODY_MAX_SEC: how long custody may be held. */
  readonly maxSec: number;
  /** Every capability the deployment catalogs, each delegated, by name. */
  readonly delegated: Readonly<Record<string, DelegatedSpec>>;
};

export type DelegationDeployment = {
  readonly leg: DelegatingEntraLeg;
  readonly catalog: CapabilityCatalog;
  readonly brokering: BrokeringNow;
  readonly spec: DelegationDeploymentSpec;
};

/** An app-registration deployment delegating for `spec.agent`, with a fresh custody key. */
export const delegationDeploymentOf = (spec: DelegationDeploymentSpec): DelegationDeployment => {
  const config = unwrap(
    parseHostConfig({
      ...BARE_HOST_ENV,
      AGENT_CLIENT_MAP: JSON.stringify({ [FIXTURE_DAG]: spec.agent }),
      ENTRA_TENANT_ID: spec.tenant,
      ENTRA_IDENTITY_MODEL: "app-registration",
      ENTRA_AGENT_IDENTITIES: JSON.stringify({ [spec.agent]: spec.agentApp }),
      DELEGATED_CUSTODY_KEYS: JSON.stringify({ active: "k1", keys: { k1: freshCustodyKey() } }),
      DELEGATED_CLIENT_APPS: CLIENT_APP,
      DELEGATED_SCOPE: SCOPE,
      DELEGATED_CUSTODY_MAX_SEC: String(spec.maxSec),
    }),
    "host config",
  );
  const legs = unwrap(planAuthorityLegs(config, ISSUER), "authority legs");
  const delegation = delegationOf(legs.entra);
  if (delegation.kind !== "delegating") throw new Error(`fixture: the deployment does not delegate: ${delegation.missing.join(", ")}`);
  const catalog = unwrap(
    parseCapabilityCatalog(Object.fromEntries(Object.entries(spec.delegated).map(([name, entry]) => [name, catalogEntryOf(name, entry)]))),
    "catalog",
  );
  return { leg: delegation.leg, catalog, brokering: brokeringOf(ISSUER, legs, catalog), spec };
};

export type PendingPlanSpec = {
  /** The initiator: its realm subject and Entra object id. */
  readonly sub: string;
  readonly oid: string;
  /** The delegated capabilities the DAG requires, in admission order. */
  readonly requirements: readonly AdmittedCapability[];
  /** The bytes of the presented user token. */
  readonly token: string;
  /** The instant the presentation is admitted: the token is valid an hour either side. */
  readonly nowMs: EpochMs;
};

/** The pending plan both admission passes build for the initiator's delegated run. */
export const pendingPlanOf = (deployment: DelegationDeployment, plan: PendingPlanSpec): PendingPlan => {
  const step = unwrap(
    planRunAuthority({
      dagId: dagIdOf(FIXTURE_DAG),
      identity: {
        kind: "user",
        sub: plan.sub as RealmSubject,
        azp: "fixture-portal",
        entra: {
          oid: unwrap(parseEntraObjectId(plan.oid), "initiator oid"),
          tid: unwrap(parseEntraTenantId(deployment.spec.tenant), "initiator tid"),
        },
      },
      agent: { kind: "mapped", agentClientId: deployment.spec.agent },
      requirements: plan.requirements.map((capability, i) => ({ nodeId: nodeId(`n${i}`), capability: capability.name })),
      brokering: deployment.brokering,
      header: { kind: "present", token: redactSecret(plan.token) },
    }),
    "planRunAuthority",
  );
  if (step.kind !== "verify-delegated") throw new Error(`fixture: expected a verify-delegated step, got ${step.kind}`);
  const nowSec = Math.floor(plan.nowMs / 1000);
  const claims = {
    ver: "2.0",
    iss: issuerFor(step.expect.tenant),
    tid: step.expect.tenant,
    aud: step.expect.audience,
    azp: CLIENT_APP,
    oid: plan.oid,
    scp: SCOPE,
    nbf: nowSec - 3600,
    exp: nowSec + 3600,
  };
  return unwrap(admitDelegatedPresentation(step, { kind: "signature-verified", claims }, plan.nowMs), "admitDelegatedPresentation");
};

/** The registered DAG an admitted run belongs to unless a suite names its own: FIXTURE_DAG, owned by the fixture team. */
const FIXTURE_REGISTERED: Pick<RegisteredDag, "id" | "team"> = { id: dagIdOf(FIXTURE_DAG), team: canonicalTeam("fixture-team") };

/**
 * `plan` admitted under `runId` for `registered` (FIXTURE_REGISTERED by
 * default), keeping the plan's own type: an AdmittedRun<PendingPlan> for a
 * pending plan, as establishment takes it. Build the plan through
 * pendingPlanOf or the planner, never by hand.
 */
export const admittedRunOf = <P extends RunAuthorityPlan>(
  plan: P,
  runId: RunId = runIdOf("fixture-run"),
  registered: Pick<RegisteredDag, "id" | "team"> = FIXTURE_REGISTERED,
): AdmittedRun<P> => admittedWith(registered, runId, plan);

/** The verified grant of a presentation of `token` by the plan's initiator. */
export const verifiedGrantOf = (deployment: DelegationDeployment, plan: PendingPlanSpec): VerifiedDelegationGrant => pendingPlanOf(deployment, plan).grant;

/**
 * The brokering a realm-brokered host with no Entra leg builds over `catalog`:
 * the bare host env through parseHostConfig and planAuthorityLegs (its Entra
 * leg dark), then brokeringOf. For tests that read only the brokering's catalog.
 */
export const brokeringOver = (catalog: CapabilityCatalog): BrokeringNow => {
  const legs = unwrap(planAuthorityLegs(unwrap(parseHostConfig(BARE_HOST_ENV), "bare host config"), ISSUER), "authority legs");
  if (legs.entra.kind !== "dark") throw new Error("fixture: a bare host's Entra leg is dark");
  return brokeringOf(ISSUER, legs, catalog);
};

/** The deployment grantCarrying presents to: one agent, one delegated Graph capability. */
const GRANT_DEPLOYMENT = delegationDeploymentOf({
  tenant: "0a0b0c0d-0000-4000-8000-0000000000aa",
  agent: "grant-fixture-agent" as AgentClientId,
  agentApp: "0a0b0c0d-0000-4000-8000-0000000000bb",
  maxSec: 3600,
  delegated: { "msgraph:sites.read": "graph" },
});

/**
 * A verified grant whose token is `token`, built by both admission passes over
 * GRANT_DEPLOYMENT. For the adapter tests that read only the grant's token: a
 * change to VerifiedDelegationGrant breaks this builder at compile time, not a
 * cast in each suite.
 */
export const grantCarrying = (token: string): VerifiedDelegationGrant =>
  verifiedGrantOf(GRANT_DEPLOYMENT, {
    sub: "grant-fixture-user",
    oid: "0a0b0c0d-0000-4000-8000-0000000000cc",
    requirements: [admittedCapabilityIn(GRANT_DEPLOYMENT.catalog, "msgraph:sites.read")],
    token,
    nowMs: epochMsOf(1_800_000_000_000),
  });
