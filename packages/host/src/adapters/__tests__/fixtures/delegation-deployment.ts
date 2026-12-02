/**
 * A delegating deployment and the pending plans it admits, each value built
 * through the production function that is its only builder, so a fixture
 * cannot drift from the invariants those functions enforce:
 *
 *   - the delegating Entra leg (its directory, custody keyring, custody cap,
 *     client apps and scope): host env through parseHostConfig, then
 *     planAuthorityLegs, then delegationOf;
 *   - an admitted delegated capability: the catalog through
 *     parseCapabilityCatalog, then admittedCapabilityOf;
 *   - a pending plan (its initiator, its delegating access in admission order
 *     and its verified grant): planRunAuthority over the deployment's
 *     brokering, then admitDelegatedPresentation over claims the expectation
 *     accepts, as a token whose signature verified would carry them.
 *
 * Only the AdmittedRun brand is left to the caller: admitRunAuthority, its
 * one builder, is the shell around the two passes this module runs.
 */

import { dagId as dagIdOf, nodeId, type Result } from "@fuguejs/framework";
import type { AgentClientId } from "../../../domain/auth.js";
import { brokeringOf, delegationOf, planAuthorityLegs } from "../../../domain/authority-legs.js";
import { admittedCapabilityOf, classifyCapability, parseCapabilityCatalog } from "../../../domain/capability-catalog.js";
import { parseHostConfig } from "../../../domain/config.js";
import { parseEntraObjectId, parseEntraTenantId } from "../../../domain/entra-guid.js";
import { issuerFor } from "../../../domain/entra-user-token.js";
import { redactSecret } from "../../../domain/redacted-secret.js";
import { admitDelegatedPresentation, planRunAuthority } from "../../../domain/run-authority.js";
import type {
  AdmittedCapability,
  BrokeringNow,
  CapabilityCatalog,
  CapabilityResource,
  DelegatingEntraLeg,
  EpochMs,
  PendingPlan,
  RealmSubject,
  VerifiedDelegationGrant,
} from "../../../domain/run-authority-contract.js";
import { freshCustodyKey } from "./custody-keyring.js";

const must = <T, E>(r: Result<T, E>, what: string): T => {
  if (!r.ok) throw new Error(`fixture: ${what}: ${JSON.stringify(r.error)}`);
  return r.value;
};

const ISSUER = "https://realm.fixture.test/realms/fugue";
const CLIENT_APP = "22222222-2222-4222-8222-222222222222";
const SCOPE = "access_as_user";
/** The one DAG the deployment maps to its agent. */
const FIXTURE_DAG = "fixture-dag";

export type DelegationDeploymentSpec = {
  /** The Entra tenant every identity and user belongs to. */
  readonly tenant: string;
  /** The one agent client and its own app registration. */
  readonly agent: AgentClientId;
  readonly agentApp: string;
  /** DELEGATED_CUSTODY_MAX_SEC: how long custody may be held. */
  readonly maxSec: number;
  /** Every capability the deployment catalogs, each delegated, by name. */
  readonly delegated: Readonly<Record<string, CapabilityResource>>;
};

export type DelegationDeployment = {
  readonly leg: DelegatingEntraLeg;
  readonly catalog: CapabilityCatalog;
  readonly brokering: BrokeringNow;
  readonly spec: DelegationDeploymentSpec;
};

/** An app-registration deployment delegating for `spec.agent`, with a fresh custody key. */
export const delegationDeploymentOf = (spec: DelegationDeploymentSpec): DelegationDeployment => {
  const config = must(
    parseHostConfig({
      DAGS_REPO_URL: "https://example.com/dags.git",
      REDIS_URL: "redis://localhost:6379",
      ADMIN_TOKEN: "0123456789abcdef-admin-token",
      ANTHROPIC_API_KEY: "sk-ant-test",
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
  const legs = must(planAuthorityLegs(config, ISSUER), "authority legs");
  const delegation = delegationOf(legs.entra);
  if (delegation.kind !== "delegating") throw new Error(`fixture: the deployment does not delegate: ${delegation.missing.join(", ")}`);
  const catalog = must(
    parseCapabilityCatalog(Object.fromEntries(Object.entries(spec.delegated).map(([name, resource]) => [name, { authority: "delegated", resource }]))),
    "catalog",
  );
  return { leg: delegation.leg, catalog, brokering: brokeringOf(ISSUER, legs, catalog), spec };
};

/** A catalog key of the deployment as admission admits it. */
export const admittedCapabilityIn = (deployment: DelegationDeployment, name: string): AdmittedCapability => {
  const classified = classifyCapability(deployment.catalog, name);
  if (classified.kind !== "brokered") throw new Error(`fixture: ${name} is not a catalog key`);
  return admittedCapabilityOf(classified.scope);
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
  const step = must(
    planRunAuthority({
      dagId: dagIdOf(FIXTURE_DAG),
      identity: {
        kind: "user",
        sub: plan.sub as RealmSubject,
        azp: "fixture-portal",
        entra: { oid: must(parseEntraObjectId(plan.oid), "initiator oid"), tid: must(parseEntraTenantId(deployment.spec.tenant), "initiator tid") },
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
  return must(admitDelegatedPresentation(step, { kind: "signature-verified", claims }, plan.nowMs), "admitDelegatedPresentation");
};

/** The verified grant of a presentation of `token` by the plan's initiator. */
export const verifiedGrantOf = (deployment: DelegationDeployment, plan: PendingPlanSpec): VerifiedDelegationGrant => pendingPlanOf(deployment, plan).grant;
