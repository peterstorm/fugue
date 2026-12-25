/**
 * The run-authority lifecycle's custody world: the real owner
 * (createRunAuthorityLifecycle) over the real delegation adapters
 * (establishDelegation, reestablishDelegation), the real custody cipher and a
 * custody store backend, with the realm mint and the Entra on-behalf-of
 * exchange as scriptable fakes. The INV-4 (custody-release) and INV-7
 * (custody-reestablishment) matrices both run on it, so a change to the
 * lifecycle's dependencies or to how delegation is established is made here
 * once, and the two matrices judge one owner over one set of fakes.
 *
 * Every value a delegated run carries is built through production's own door
 * (delegation-fixtures.ts): the leg from the host env, the plan and its
 * VerifiedDelegationGrant through admission's two passes. The custody store
 * backends are the contract's (custody-store-contract.ts).
 *
 * Every fault knob is read at call time, so a row arms it between steps.
 * Everything the owner did is recorded: each custody write (put), each
 * release (delete), each minting handle built (forRun) and each log line.
 */

import { err, ok, type RunId } from "@fuguejs/framework";
import { createCustodyCipher } from "../../adapters/custody-cipher.js";
import { establishDelegation, reestablishDelegation } from "../../adapters/delegation-establishment.js";
import { createAppRegistrationAuthority } from "../../adapters/entra-app-registration-authority.js";
import type { EntraTokenEndpoint } from "../../adapters/entra-token-endpoint.js";
import { createRunAuthorityLifecycle } from "../../adapters/run-authority-lifecycle.js";
import { identityResolverOf } from "../../adapters/run-authority-wiring.js";
import type { AgentClientId } from "../../domain/auth.js";
import { base64url } from "../../domain/base64url.js";
import { inspectFederatedAssertion } from "../../domain/federated-assertion.js";
import type {
  AppAcquisitionFault,
  DelegatedGrantFault,
  EntraAgentAuthority,
  RealmAssertionMint,
} from "../../domain/capability-authority-contract.js";
import type {
  DelegatedCustodyStore,
  EstablishDelegationDeps,
  EstablishFn,
  ReestablishDelegationDeps,
  RunAuthorityLifecycle,
} from "../../domain/delegated-custody-contract.js";
import { epochMsOf } from "../../domain/duration.js";
import { orgHostOf } from "../../domain/__tests__/fixtures.js";
import type { HostError } from "../../domain/host-error.js";
import type { RegisteredDag } from "../../domain/registry.js";
import type {
  AdmittedRun,
  BoundAuthority,
  CapabilityCatalog,
  DelegatingEntraLeg,
  EntraClientId,
  EntraTenantId,
  Initiator,
  PendingPlan,
  RawCapabilityRequirement,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
} from "../../domain/run-authority-contract.js";
import type { DurationMs, EpochMs } from "../../domain/primitives.js";
import type { TenantId } from "../../domain/tenant-id.js";
import type { CustodyBackend } from "./custody-store-contract.js";
import { createDelegatedCustodyStoreFake } from "./delegated-custody-store-fake.js";
import { delegatingLegOf, pendingPlanOf, required } from "./delegation-fixtures.js";
import { admittedWith, handlesThrough, SILENT_LOGGER } from "./run-authority-fakes.js";
import { match } from "ts-pattern";

// ── The delegating party ─────────────────────────────────────────────────────

/** Who delegates to whom, for what: the routed tenant, the agent and its Entra identity, the initiator, the run's needs. */
export type DelegationParty = {
  /** The routed tenant: the custody keyspace. */
  readonly tenant: TenantId;
  readonly agent: AgentClientId;
  readonly agentEntra: EntraClientId;
  /** The Entra tenant of the agent's identity and of the initiator's principal. */
  readonly entraTenant: EntraTenantId;
  readonly initiator: Initiator;
  readonly catalog: CapabilityCatalog;
  /** A delegated run's requirements: at least one delegated capability of `catalog`. */
  readonly requirements: readonly RawCapabilityRequirement[];
  /** The DAG and owning team a delegated run of this party is admitted for. */
  readonly dag: Pick<RegisteredDag, "id" | "team">;
  /** When the party's presentations were admitted (pass 2's instant), and when the presented tokens expire. */
  readonly admittedAtMs: number;
  readonly tokenExpiresAtMs: number;
};

/** The delegating leg of a host mapping `party`'s agent, under custody max `maxSec`. */
export const partyLegOf = (party: DelegationParty, maxSec: number): DelegatingEntraLeg =>
  delegatingLegOf({ agent: party.agent, agentEntra: party.agentEntra, entraTenant: party.entraTenant, maxSec });

/** The pending plan admission answers for a delegated run of `party` presenting `token`. */
export const delegatedPlanOf = (party: DelegationParty, token = "user-token-1"): PendingPlan =>
  pendingPlanOf({
    // Pass 1's expectation reads the leg's directory and delegation keys, never its custody max.
    leg: partyLegOf(party, 60),
    catalog: party.catalog,
    requirements: party.requirements,
    agent: party.agent,
    initiator: party.initiator,
    token,
    expiresAtMs: epochMsOf(party.tokenExpiresAtMs),
    admittedAtMs: epochMsOf(party.admittedAtMs),
  });

/** The grant a presentation of `token` for `party` is verified into. */
export const delegatedGrantOf = (party: DelegationParty, token: string): VerifiedDelegationGrant => delegatedPlanOf(party, token).grant;

/** A delegated run of `party` admitted under `runId`, presenting `token`. */
export const admittedDelegated = (party: DelegationParty, runId: RunId, token?: string): AdmittedRun<PendingPlan> =>
  admittedWith(party.dag, runId, delegatedPlanOf(party, token));

// ── The transports the exchange crosses ──────────────────────────────────────

/** What a down Redis answers each custody operation. */
export const CUSTODY_PUT_DOWN: HostError = { kind: "redis-unavailable", operation: "custody put" };
export const CUSTODY_GET_DOWN: HostError = { kind: "redis-unavailable", operation: "custody get" };
export const CUSTODY_DEL_DOWN: HostError = { kind: "redis-unavailable", operation: "custody del" };

/** The world's fault knobs, read at call time. */
export type CustodyFaults = {
  /** `fails`: put answers Err, writing nothing; `ambiguous`: put writes, then answers Err. */
  put?: "fails" | "ambiguous";
  /** The realm mint's fault. */
  mint?: AppAcquisitionFault;
  /** The on-behalf-of exchange's fault. */
  exchange?: DelegatedGrantFault;
  /** Re-establishment's custody read fails. */
  read?: boolean;
  /** Re-establishment answers a custody defect. */
  defect?: boolean;
  /** Release's delete fails. */
  release?: boolean;
};

/** The refresh credential the Entra fake issues at its `n`th establishment (from 1): the secret custody seals. */
export const refreshSecretOf = (n: number): string => `refresh-secret-${n}`;

/**
 * Every branded value the transports answer is built by its production owner,
 * never forged: the realm's assertion by inspectFederatedAssertion over a
 * compact JWT granting the exchange and the capability, Entra's credentials by
 * the app-registration authority reading a 2xx token-endpoint answer
 * (entra-token-endpoint.ts), and the agent's Entra identity by the wiring's
 * resolver over the leg's directory. A grant, an expiry rule or a field those
 * owners gain reaches the fakes from the same place.
 */
const segment = (value: unknown): string => base64url(new TextEncoder().encode(JSON.stringify(value)));

/** The compact JWT the realm mints for `capability`: the Entra-exchange audience, and the exchange and capability grants. */
const realmJwtFor = (capability: string): string =>
  `${segment({ alg: "RS256" })}.${segment({ aud: "api://AzureADTokenExchange", scope: `entra-exchange ${capability}` })}.c2ln`;

const realmMint = (faults: CustodyFaults): RealmAssertionMint => ({
  mintFederationAssertion: async (_agent, capability) =>
    faults.mint === undefined ? ok(required(inspectFederatedAssertion(realmJwtFor(capability.name), capability), "realm assertion")) : err(faults.mint),
});

/** A 2xx token-endpoint answer: the access credential `token`, and the refresh credential an on-behalf-of answer carries. */
const issued = (token: string, refresh?: string) => ({
  status: 200,
  json: { access_token: token, expires_in: 3600, ...(refresh === undefined ? {} : { refresh_token: refresh }) },
});

/**
 * The app-registration authority over the leg's directory, its token endpoint
 * answering every grant with a credential: the nth on-behalf-of's refresh
 * credential is refreshSecretOf(n). An armed exchange fault answers in place
 * of the endpoint, after the exchange hook ran.
 */
const entraOf = (leg: DelegatingEntraLeg, faults: CustodyFaults, onExchange: () => void): EntraAgentAuthority => {
  const { directory } = leg;
  if (directory.model !== "app-registration") throw new Error("the world's leg is an app-registration deployment");
  let exchanges = 0;
  const endpoint: EntraTokenEndpoint = {
    http: {
      post: async (_url, body) => {
        const grant = new URLSearchParams(body).get("grant_type");
        if (grant === "client_credentials") return issued("app-access");
        if (grant === "refresh_token") return issued("redeemed-access");
        return issued("delegated-access", refreshSecretOf(exchanges));
      },
    },
    logger: SILENT_LOGGER,
  };
  const authority = createAppRegistrationAuthority({ directory, endpoint });
  return {
    ...authority,
    establishDelegation: async (identity, assertion, user, resource, signal) => {
      onExchange();
      if (faults.exchange !== undefined) return err(faults.exchange);
      exchanges += 1;
      return authority.establishDelegation(identity, assertion, user, resource, signal);
    },
  };
};

/**
 * Everything establishment and re-establishment need but custody: the
 * party's Entra identity, its scopes, the scripted transports, the real
 * cipher over the leg's keyring, the leg and the clock.
 */
export const delegationExchangeOf = (spec: {
  readonly party: Pick<DelegationParty, "agentEntra" | "entraTenant" | "requirements">;
  readonly leg: DelegatingEntraLeg;
  readonly faults: CustodyFaults;
  readonly now: () => EpochMs;
  readonly dynamicsOrgHost?: string;
  /** Called as each on-behalf-of exchange is made: a row advances its clock here to make the exchange take time. */
  readonly onExchange?: () => void;
}): Omit<ReestablishDelegationDeps, "custody"> => ({
  identityOf: identityResolverOf(spec.leg.directory),
  assignedScopes: () => new Set(spec.party.requirements.map(({ capability }) => capability)),
  mint: realmMint(spec.faults),
  entra: entraOf(spec.leg, spec.faults, spec.onExchange ?? (() => {})),
  cipher: createCustodyCipher(spec.leg.delegation.keys),
  leg: spec.leg,
  now: spec.now,
  ...(spec.dynamicsOrgHost === undefined ? {} : { dynamicsOrgHost: orgHostOf(spec.dynamicsOrgHost) }),
});

// ── The world ────────────────────────────────────────────────────────────────

export type LogLine = { readonly level: "info" | "warn" | "error"; readonly msg: string; readonly data: Record<string, unknown> | undefined };

export type CustodyWorldOptions = {
  readonly party: DelegationParty;
  readonly backend: CustodyBackend;
  /** DELEGATED_CUSTODY_MAX_SEC of the world's leg. */
  readonly maxSec: number;
  /** The owner's and the delegation adapters' clock. */
  readonly now: () => EpochMs;
  /** The store's clock; the owner's by default. A store reads it without the side effects a ticking owner clock has. */
  readonly storeNow?: () => EpochMs;
  readonly faults?: CustodyFaults;
  /** Replaces the real establishDelegation. */
  readonly establish?: EstablishFn;
};

/**
 * The world's store as the owner and the adapters reach it: each write and
 * release recorded in order, each scripted fault answered in place of the
 * store's own answer.
 */
const faultedCustody = (store: DelegatedCustodyStore, faults: CustodyFaults) => {
  const writes: RunId[] = [];
  const releases: RunId[] = [];
  const writing: Pick<DelegatedCustodyStore, "put"> = {
    put: async (held, at) => {
      writes.push(held.sealed.binding.runId);
      if (faults.put === "fails") return err(CUSTODY_PUT_DOWN);
      const written = await store.put(held, at);
      return faults.put === "ambiguous" ? err(CUSTODY_PUT_DOWN) : written;
    },
  };
  const reading: Pick<DelegatedCustodyStore, "get"> = {
    get: async (binding) => (faults.read === true ? err(CUSTODY_GET_DOWN) : store.get(binding)),
  };
  const deleting: Pick<DelegatedCustodyStore, "delete"> = {
    delete: async (runId) => {
      releases.push(runId);
      return faults.release === true ? err(CUSTODY_DEL_DOWN) : store.delete(runId);
    },
  };
  return { writes, releases, writing, reading, deleting };
};

/** Establishes a delegated run of the party for its record through `lifecycle`: custody held, one write; its bound. */
const recordedThrough =
  (lifecycle: RunAuthorityLifecycle, party: DelegationParty) =>
  async (runId: RunId, window: DurationMs): Promise<BoundAuthority<UserDelegatedAuthority>> => {
    const bounds: BoundAuthority[] = [];
    const result = await lifecycle.establishForRecord(admittedDelegated(party, runId), window, async (bound) => {
      bounds.push(bound);
      return ok(undefined);
    });
    const [bound] = bounds;
    if (!result.ok || bound === undefined) throw new Error(`establishment failed: ${JSON.stringify(result)}`);
    return match<BoundAuthority, BoundAuthority<UserDelegatedAuthority>>(bound)
      .with({ authority: { kind: "user-delegated" } }, (delegated) => delegated)
      .otherwise(() => { throw new Error("the recorded run is not delegated"); });
  };

export const custodyLifecycleWorld = (options: CustodyWorldOptions) => {
  const { party, backend, maxSec, now } = options;
  const faults: CustodyFaults = { ...options.faults };
  const handlesOver: BoundAuthority[] = [];
  const logs: LogLine[] = [];
  const { store, atRest } = backend.open(options.storeNow ?? now);
  const { writes, releases, writing, reading, deleting } = faultedCustody(store, faults);
  const leg = partyLegOf(party, maxSec);
  const exchange = delegationExchangeOf({ party, leg, faults, now });
  const line = (level: LogLine["level"]) => (msg: string, data?: Record<string, unknown>) => void logs.push({ level, msg, data });
  // No world row mints: a handle's broker is never called.
  const handles = handlesThrough({ mintFor: async () => ok({}) });

  const lifecycle = createRunAuthorityLifecycle({
    establish: options.establish ?? ((admitted, window) => establishDelegation(SILENT_LOGGER)({ ...exchange, custody: writing }, admitted, window)),
    reestablish: async (bound, grant) =>
      faults.defect === true ? err({ kind: "custody-defect", fault: "cap-exceeded" }) : reestablishDelegation(SILENT_LOGGER)({ ...exchange, custody: reading }, bound, grant),
    brokering: { kind: "brokered", catalog: party.catalog, entra: leg },
    capabilityAuthority: {
      forRun: (bound) => {
        handlesOver.push(bound);
        return handles.forRun(bound);
      },
    },
    custody: deleting,
    logger: { info: line("info"), warn: line("warn"), error: line("error") },
    now,
  });

  return {
    lifecycle,
    store,
    atRest,
    leg,
    faults,
    writes,
    releases,
    handlesOver,
    logs,
    /** Each release cause the owner logged, in order. */
    causes: (): readonly unknown[] => logs.flatMap((l) => (l.data?.["cause"] !== undefined ? [l.data["cause"]] : [])),
    /** Each log line as [level, data]. */
    diagnostics: (): readonly (readonly [LogLine["level"], unknown])[] => logs.map(({ level, data }) => [level, data] as const),
    recorded: recordedThrough(lifecycle, party),
  };
};

export type CustodyWorld = ReturnType<typeof custodyLifecycleWorld>;

// ── The delegation adapters on their own ─────────────────────────────────────

/**
 * establishDelegation and reestablishDelegation without the owner: the same
 * scripted transports and real cipher, over the custody store fake, on a
 * clock the row controls. Each on-behalf-of exchange advances that clock by
 * the spec's exchange time, so a row can observe which clock read an adapter took.
 */
export const delegationAdapterWorld = (spec: {
  readonly party: DelegationParty;
  readonly runId: RunId;
  readonly start: number;
  /** DELEGATED_CUSTODY_MAX_SEC of the world's leg. */
  readonly maxSec: number;
  readonly exchangeMs: number;
}) => {
  let nowMs = spec.start;
  const clock = (): EpochMs => epochMsOf(nowMs);
  const leg = partyLegOf(spec.party, spec.maxSec);
  const exchange = delegationExchangeOf({
    party: spec.party,
    leg,
    faults: {},
    now: clock,
    onExchange: () => {
      nowMs += spec.exchangeMs;
    },
  });
  const custody = createDelegatedCustodyStoreFake({ tenant: spec.party.tenant, now: clock });
  // Both adapters share the one exchange and the one store.
  const deps: EstablishDelegationDeps & ReestablishDelegationDeps = { ...exchange, custody };
  const admitted = admittedDelegated(spec.party, spec.runId);
  return {
    establishDeps: deps,
    reestablishDeps: deps,
    admitted,
    grant: admitted.plan.grant,
    now: (): number => nowMs,
    advance: (ms: number): void => {
      nowMs += ms;
    },
  };
};
