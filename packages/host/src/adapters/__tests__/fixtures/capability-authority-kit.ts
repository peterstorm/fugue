/**
 * The capability authority tests' shared fixtures: one catalog, the access the
 * real admission module builds over it (classifyCapabilities, then accessOf),
 * the bound runs of each brokered kind (boundAuthorityOf), the custody window
 * and the branded Entra identity. The unit and the property suites differ only
 * in how they drive the authority, so a change to the catalog's parse,
 * accessOf, boundAuthorityOf or the identity's brand is made here once.
 */

import { nodeId, type Result, type RunId } from "@fuguejs/framework";
import type { AgentClientId } from "../../../domain/auth.js";
import type { AcquiredCredential, EntraIdentityRef, ExpiresInSec } from "../../../domain/capability-authority-contract.js";
import { admittedCapabilityOf, classifyCapabilities, classifyCapability, parseCapabilityCatalog } from "../../../domain/capability-catalog.js";
import { openDelegationWindow } from "../../../domain/delegated-custody.js";
import { parseCustodySeconds } from "../../../domain/__tests__/fixtures/custody-seconds.js";
import { durationOfMs, epochMsOf } from "../../../domain/duration.js";
import { redactSecret } from "../../../domain/redacted-secret.js";
import { boundAuthorityOf } from "../../../domain/bound-authority.js";
import { accessOf } from "../../../domain/run-authority.js";
import type {
  AdmittedCapability,
  BoundAuthority,
  Brand,
  BrokeredRunAuthority,
  CapabilityCatalog,
  DelegatingAccess,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  Initiator,
  RealmSubject,
  RunAccess,
} from "../../../domain/run-authority-contract.js";

/** The adapter tests' one Ok-or-throw: `what` names the step in the failure, when a fixture builds through several. */
export const unwrap = <T, E>(r: Result<T, E>, what = "expected Ok"): T => {
  if (!r.ok) throw new Error(`fixture: ${what}: ${JSON.stringify(r.error)}`);
  return r.value;
};

/**
 * A catalog key as admission admits it: classified against `catalog`, then
 * admittedCapabilityOf. The one copy of that step every fixture shares.
 */
export const admittedCapabilityIn = (catalog: CapabilityCatalog, name: string): AdmittedCapability => {
  const classified = classifyCapability(catalog, name);
  if (classified.kind !== "brokered") throw new Error(`fixture: ${name} is not a catalog key`);
  return admittedCapabilityOf(classified.scope);
};

export const T0 = 1_800_000_000_000;
export const DAY_MS = 86_400_000;
export const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10" as EntraTenantId;

export const MAIL_SEND = "msgraph:mail.send";
export const SITES_READ = "msgraph:sites.read";
export const DYNAMICS_READ = "dynamics:read";
/** A catalog key no narrowed handle serves. */
export const CALENDAR_READ = "msgraph:calendar.read";

/** The catalog every capability authority test admits against: two app keys, two delegated. */
export const CATALOG = unwrap(
  parseCapabilityCatalog({
    [MAIL_SEND]: { authority: "app", resource: "graph" },
    [SITES_READ]: { authority: "delegated", resource: "graph", permissions: ["Sites.Read.All"] },
    [DYNAMICS_READ]: { authority: "delegated", resource: "dynamics", permissions: ["user_impersonation"] },
    [CALENDAR_READ]: { authority: "app", resource: "graph" },
  }),
);

/** A key of CATALOG as admission admits it. */
export const admittedOf = (name: string): AdmittedCapability => admittedCapabilityIn(CATALOG, name);

/** The access the real admission module builds for `names`: classified against the catalog, then accessOf. */
export const accessFor = (names: readonly string[]): RunAccess =>
  accessOf(unwrap(classifyCapabilities(CATALOG, names.map((capability) => ({ nodeId: nodeId("n"), capability })))));

/** The app access admission builds for `names` (app keys of CATALOG only). */
export const appAccessFor = (names: readonly string[]): Extract<RunAccess, { readonly kind: "app" }> => {
  const access = accessFor(names);
  if (access.kind !== "app") throw new Error("fixture: expected app access");
  return access;
};

/** The delegating access admission builds for `names` (at least one delegated key of CATALOG). */
export const delegatingAccessFor = (names: readonly string[]): DelegatingAccess => {
  const access = accessFor(names);
  if (access.kind !== "delegating") throw new Error("fixture: expected delegating access");
  return access;
};

/** A day-long run whose custody may be held an hour (the HITL run TTL's default cap). */
export const WINDOW = openDelegationWindow(epochMsOf(T0), durationOfMs(DAY_MS), unwrap(parseCustodySeconds(3600, 604_800)));

/** A user `sub` signed in as Entra object `oid` of TENANT. */
export const initiatorOf = (sub: string, oid: string): Initiator => ({
  realmSub: sub as RealmSubject,
  entra: { oid: oid as EntraObjectId, tid: TENANT },
});

export const agentRun = (runId: RunId, agent: AgentClientId, names: readonly string[]): BoundAuthority<BrokeredRunAuthority> =>
  boundAuthorityOf<BrokeredRunAuthority>({ runId, authority: { kind: "agent", agentClientId: agent, access: appAccessFor(names) } });

export const userAppRun = (runId: RunId, agent: AgentClientId, initiator: Initiator, names: readonly string[]): BoundAuthority<BrokeredRunAuthority> =>
  boundAuthorityOf<BrokeredRunAuthority>({ runId, authority: { kind: "user-app", agentClientId: agent, initiator, access: appAccessFor(names) } });

export const delegatedRun = (runId: RunId, agent: AgentClientId, initiator: Initiator, names: readonly string[]): BoundAuthority<BrokeredRunAuthority> =>
  boundAuthorityOf<BrokeredRunAuthority>({
    runId,
    authority: { kind: "user-delegated", agentClientId: agent, initiator, access: delegatingAccessFor(names), delegation: WINDOW },
  });

/** The key a Brand adds to its base type. */
type BrandKey = keyof Brand<unknown, "any">;

/** One EntraIdentityRef variant's own fields, without the brand: what its builder writes before branding it. */
type EntraIdentityFields<M extends EntraIdentityRef["model"]> = Omit<Extract<EntraIdentityRef, { readonly model: M }>, BrandKey>;

/**
 * The wiring's private EntraIdentityResolver is the only builder; this is the
 * one place the adapter tests brand an identity, of `tenant` (TENANT by default).
 * Each variant's literal is checked against that variant's own fields before
 * the brand cast, so a field added to, renamed in or dropped from either
 * variant breaks this fixture at compile time.
 */
export const entraIdentityOf = (
  identity: string,
  model: { readonly kind: "app-registration" } | { readonly kind: "agent-id"; readonly blueprint: string } = { kind: "app-registration" },
  tenant: EntraTenantId = TENANT,
): EntraIdentityRef =>
  model.kind === "agent-id"
    ? ({
        model: "agent-id",
        tenant,
        blueprint: model.blueprint as EntraClientId,
        identity: identity as EntraClientId,
      } satisfies EntraIdentityFields<"agent-id">) as EntraIdentityRef
    : ({ model: "app-registration", tenant, identity: identity as EntraClientId } satisfies EntraIdentityFields<"app-registration">) as EntraIdentityRef;

/** An acquired credential as the Entra token endpoint parses one (its private acquiredCredentialOf is the only builder). */
export const credentialOf = (token: string, expiresInSec = 3600): AcquiredCredential =>
  ({ accessToken: redactSecret(token), expiresInSec: expiresInSec as ExpiresInSec }) as AcquiredCredential;
