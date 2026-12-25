/**
 * composeRunAuthorityWiring: the one production composition of the identity
 * subsystem (CT-2). Nothing else calls planAuthorityLegs at boot, builds an
 * EntraIdentityRef, or holds the capability authority.
 *
 *   1. planAuthorityLegs: a refused topology is the Err, every offender named;
 *      AGENT_CLIENT_SCOPES names the catalog does not define warn once.
 *   2. brokeringOf builds BrokeringNow once: admission and the lifecycle's
 *      drift check read that one value (IN-21).
 *   3. mintLegsOf decides the mint path: wired (HTTP realm mint, the Entra
 *      adapter of the directory's model, the identity resolver) or dark
 *      (everything answers unconfigured naming missing keys, zero egress).
 *   4. delegationOf decides the delegated path: delegating (custody cipher,
 *      (re)establishment over the Redis custody store, run custody cells, the
 *      INV-5 delegated audience) or unavailable (unconfigured, zero egress,
 *      zero custody writes).
 *   5. The capability authority, the run-authority lifecycle (its only
 *      holder) and the admission.
 *
 * The capability authority is never exposed, so no run can mint outside a
 * lifecycle bracket.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { AgentClientId } from "../domain/auth.js";
import {
  brokeringOf,
  delegatedAudienceFor,
  delegatedOverridesFault,
  delegationOf,
  mintLegsOf,
  planAuthorityLegs,
  type DelegationAnswer,
} from "../domain/authority-legs.js";
import type {
  AuditPort,
  EntraAgentAuthority,
  EntraIdentityRef,
  EntraIdentityResolver,
  RunCustodyCellOf,
} from "../domain/capability-authority-contract.js";
import {
  brokeredNamespacesOf,
  delegatedOverridesOf,
  uncataloguedAssignmentsOf,
  type AssignedScopes,
  type CapabilityName,
} from "../domain/capability-catalog.js";
import type {
  DelegatedAudienceAnswer,
  DelegatedCustodyStore,
  EstablishDelegationDeps,
  EstablishFn,
  ReestablishDelegationDeps,
  ReestablishFn,
  RunContinuityWiring,
} from "../domain/delegated-custody-contract.js";
import type { DynamicsOrgHost } from "../domain/dynamics-org-host.js";
import type {
  AuthorityLegs,
  BrokeringNow,
  ComposeRunAuthorityWiringInput,
  EntraDirectory,
  IdentityConfigFault,
  IdentityTransports,
  MintLegs,
} from "../domain/run-authority-contract.js";
import type { EpochMs, NonEmptyArray } from "../domain/primitives.js";
import type { LogPort } from "../ports.js";
import { createAgentClientCredentials } from "./agent-client-credentials.js";
import { createCapabilityAuthority } from "./capability-authority.js";
import { createCustodyCipher } from "./custody-cipher.js";
import { createRedisDelegatedCustodyStore } from "./delegated-custody-store-redis.js";
import { establishDelegation, reestablishDelegation } from "./delegation-establishment.js";
import { createAgentIdAuthority } from "./entra-agent-id-authority.js";
import { createAppRegistrationAuthority } from "./entra-app-registration-authority.js";
import type { EntraTokenEndpoint } from "./entra-token-endpoint.js";
import { createEntraJwks } from "./entra-user-token-verifier.js";
import { createHttpRealmAssertionMint } from "./realm-assertion-mint-http.js";
import { requireHitlRedisPort } from "./redis-connectivity.js";
import { createReauthorizationVerifier, createRunAuthorityAdmission } from "./run-authority-admission.js";
import { createRunAuthorityLifecycle } from "./run-authority-lifecycle.js";
import { createRunCustodyCell } from "./run-custody-cell.js";
import { absentOf, createUnwiredMintPath, type Absent, type MintPath } from "./unwired-mint-path.js";

/** The continuity view, plus the boot legs and BrokeringNow every consumer reads. */
export type RunAuthorityWiring = RunContinuityWiring & {
  readonly legs: AuthorityLegs;
  readonly brokering: BrokeringNow;
};

// ── The mint path: one mintLegsOf decision ───────────────────────────────────

/** The one builder: the brand records the ref was read from the agent's own entry in the wired directory. */
const entraIdentityRefOf = (directory: EntraDirectory, agent: AgentClientId): EntraIdentityRef | undefined =>
  match(directory)
    .with({ model: "agent-id" }, ({ tenant, agents }) => {
      const own = agents.get(agent);
      return own === undefined
        ? undefined
        : ({ model: "agent-id" as const, tenant, blueprint: own.blueprint, identity: own.identity } as EntraIdentityRef);
    })
    .with({ model: "app-registration" }, ({ tenant, agents }) => {
      const identity = agents.get(agent);
      return identity === undefined ? undefined : ({ model: "app-registration" as const, tenant, identity } as EntraIdentityRef);
    })
    .exhaustive();

/** Exported so test fakes resolve identities through the one builder instead of forging the brand. */
export const identityResolverOf =
  (directory: EntraDirectory): EntraIdentityResolver =>
  (agent) => {
    const ref = entraIdentityRefOf(directory, agent);
    return ref === undefined ? err(absentOf(["ENTRA_AGENT_IDENTITIES"])) : ok(ref);
  };

const entraAuthorityOf = (directory: EntraDirectory, endpoint: EntraTokenEndpoint): EntraAgentAuthority =>
  match(directory)
    .with({ model: "agent-id" }, () => createAgentIdAuthority({ endpoint }))
    .with({ model: "app-registration" }, (appRegistration) => createAppRegistrationAuthority({ directory: appRegistration, endpoint }))
    .exhaustive();

const mintPathOf = (legs: MintLegs, transports: IdentityTransports, logger: LogPort): MintPath =>
  match(legs)
    .returnType<MintPath>()
    .with({ kind: "wired" }, ({ keycloak, entra }) => ({
      mint: createHttpRealmAssertionMint({
        tokenUrl: keycloak.tokenUrl,
        credentials: createAgentClientCredentials(keycloak.credentials),
        http: transports.realmToken,
        logger,
      }),
      entra: entraAuthorityOf(entra.directory, { http: transports.entraToken, logger }),
      identityOf: identityResolverOf(entra.directory),
    }))
    .with({ kind: "dark" }, ({ missing }) => createUnwiredMintPath(missing))
    .exhaustive();

// ── The delegated path: one delegationOf decision ────────────────────────────

type DelegatedPath = {
  readonly establish: EstablishFn;
  readonly reestablish: ReestablishFn;
  readonly custodyCellOf: RunCustodyCellOf;
  readonly audienceOf: (agent: AgentClientId) => DelegatedAudienceAnswer;
};

/** The realm-side scope assignment and the Dataverse host, read alike by both paths. */
type Gate = {
  readonly assignedScopes: (agent: AgentClientId) => ReadonlySet<CapabilityName>;
  readonly dynamicsOrgHost?: DynamicsOrgHost;
};

type DelegatedPathDeps = MintPath &
  Gate & {
    readonly custody: DelegatedCustodyStore;
    readonly logger: LogPort;
    readonly now: () => EpochMs;
  };

/** Every establishment and redemption answers unconfigured naming the unset keys; no egress, no custody write. */
const unwiredDelegatedPath = (missing: Absent["keys"]): DelegatedPath => {
  const absent = err(absentOf(missing));
  return {
    establish: async () => absent,
    reestablish: async () => absent,
    custodyCellOf: () => ({ redeem: async () => absent }),
    audienceOf: () => ({ kind: "delegation-unconfigured" }),
  };
};

const delegatedPathOf = (delegation: DelegationAnswer, deps: DelegatedPathDeps): DelegatedPath =>
  match(delegation)
    .returnType<DelegatedPath>()
    .with({ kind: "delegating" }, ({ leg }) => {
      const { custody, logger, ...exchange } = deps;
      const cipher = createCustodyCipher(leg.delegation.keys);
      const establishment: EstablishDelegationDeps & ReestablishDelegationDeps = { ...exchange, cipher, custody, leg };
      const establish = establishDelegation(logger);
      const reestablish = reestablishDelegation(logger);
      const { mint, entra, now } = exchange;
      return {
        establish: (admitted, window) => establish(establishment, admitted, window),
        reestablish: (bound, grant) => reestablish(establishment, bound, grant),
        custodyCellOf: (bound) => createRunCustodyCell({ custody, cipher, mint, entra, logger, now }, bound),
        // INV-5: the owner's audience.
        audienceOf: (agent) => {
          const audience = delegatedAudienceFor(leg.directory, agent);
          return audience.ok
            ? { kind: "audience", audience: audience.value, tenant: leg.directory.tenant, scope: leg.delegation.scope }
            : audience.error;
        },
      };
    })
    .with({ kind: "unavailable" }, ({ missing }) => unwiredDelegatedPath(missing))
    .exhaustive();

/** AGENT_CLIENT_SCOPES: an agent's own entry, else nothing assigned (an inherited key is never an agent). */
const assignedScopesOf = (scopes: AssignedScopes): ((agent: AgentClientId) => ReadonlySet<CapabilityName>) => {
  const assigned = new Map(Object.entries(scopes).map(([agent, names]) => [agent, new Set(names)]));
  const none: ReadonlySet<CapabilityName> = new Set();
  return (agent) => assigned.get(agent) ?? none;
};

// ── The composition ──────────────────────────────────────────────────────────

export const composeRunAuthorityWiring = (input: ComposeRunAuthorityWiringInput): Result<RunAuthorityWiring, NonEmptyArray<IdentityConfigFault>> => {
  const { config, catalog, redis, routedTenant, transports, logger, tracer, audit, now } = input;
  const planned = planAuthorityLegs(config, config.REALM_JWT_ISSUER);
  if (!planned.ok) return planned;
  const legs = planned.value;
  const unwired = delegatedOverridesFault(config.REALM_JWT_ISSUER, legs.entra, delegatedOverridesOf(config.CAPABILITY_AUTHORITY, catalog));
  if (unwired !== undefined) return err([unwired]);
  const assigned = config.AGENT_CLIENT_SCOPES ?? {};
  const uncatalogued = uncataloguedAssignmentsOf(assigned, catalog);
  if (uncatalogued.length > 0) {
    logger.warn(
      "AGENT_CLIENT_SCOPES assigns scope(s) the loaded capability catalog does not define; they grant nothing and a DAG " +
        `requiring one is refused at run start: ${uncatalogued.map(({ agent, scope }) => `${agent} → ${JSON.stringify(scope)}`).join(", ")}`,
    );
  }
  const brokering = brokeringOf(config.REALM_JWT_ISSUER, legs, catalog);
  const mintPath = mintPathOf(mintLegsOf(legs), transports, logger);
  const delegation = delegationOf(legs.entra);
  const custody = createRedisDelegatedCustodyStore(requireHitlRedisPort(redis), routedTenant);
  const { DYNAMICS_ORG_HOST: dynamicsOrgHost } = config;
  const gate: Gate = { assignedScopes: assignedScopesOf(assigned), ...(dynamicsOrgHost === undefined ? {} : { dynamicsOrgHost }) };
  const { establish, reestablish, custodyCellOf, audienceOf } = delegatedPathOf(delegation, { ...mintPath, ...gate, custody, logger, now });
  const capabilityAuthority = createCapabilityAuthority({
    ...mintPath,
    ...gate,
    brokered: brokeredNamespacesOf(catalog),
    custodyCellOf,
    graph: transports.graph,
    tracer,
    logger,
    // The wiring is the audit channel's only builder.
    audit: audit as AuditPort,
    now,
  });
  const jwks = createEntraJwks(transports.entraJwks);
  return ok({
    legs,
    brokering,
    admitRunAuthority: createRunAuthorityAdmission({ brokering, agentClientMap: config.AGENT_CLIENT_MAP, jwks, now }),
    lifecycle: createRunAuthorityLifecycle({ establish, reestablish, brokering, capabilityAuthority, custody, logger, now }),
    delegatedAudience: audienceOf,
    verifyReauthorization: createReauthorizationVerifier({ legs, jwks, now }),
  });
};
