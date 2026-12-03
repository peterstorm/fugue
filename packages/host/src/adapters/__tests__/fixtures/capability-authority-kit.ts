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
import { openDelegationWindow, parseCustodySeconds } from "../../../domain/delegated-custody.js";
import { durationOfMs, epochMsOf } from "../../../domain/duration.js";
import { redactSecret } from "../../../domain/redacted-secret.js";
import { boundAuthorityOf } from "../../../domain/bound-authority.js";
import { accessOf } from "../../../domain/run-authority.js";
import type {
  AdmittedCapability,
  BoundAuthority,
  BrokeredRunAuthority,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  Initiator,
  RealmSubject,
  RunAccess,
} from "../../../domain/run-authority-contract.js";

export const unwrap = <T, E>(r: Result<T, E>): T => {
  if (!r.ok) throw new Error(`fixture: expected Ok, got ${JSON.stringify(r.error)}`);
  return r.value;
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
    [SITES_READ]: { authority: "delegated", resource: "graph" },
    [DYNAMICS_READ]: { authority: "delegated", resource: "dynamics" },
    [CALENDAR_READ]: { authority: "app", resource: "graph" },
  }),
);

/** A catalog key as admission admits it. */
export const admittedOf = (name: string): AdmittedCapability => {
  const classified = classifyCapability(CATALOG, name);
  if (classified.kind !== "brokered") throw new Error(`fixture: ${name} is not a catalog key`);
  return admittedCapabilityOf(classified.scope);
};

/** The access the real admission module builds for `names`: classified against the catalog, then accessOf. */
export const accessFor = (names: readonly string[]): RunAccess =>
  accessOf(unwrap(classifyCapabilities(CATALOG, names.map((capability) => ({ nodeId: nodeId("n"), capability })))));

const appAccessFor = (names: readonly string[]) => {
  const access = accessFor(names);
  if (access.kind !== "app") throw new Error("fixture: expected app access");
  return access;
};

const delegatingAccessFor = (names: readonly string[]) => {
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

/** The wiring's private EntraIdentityResolver is the only builder; this is the one place the tests brand an identity. */
export const entraIdentityOf = (
  identity: string,
  model: { readonly kind: "app-registration" } | { readonly kind: "agent-id"; readonly blueprint: string } = { kind: "app-registration" },
): EntraIdentityRef =>
  (model.kind === "agent-id"
    ? { model: "agent-id", tenant: TENANT, blueprint: model.blueprint as EntraClientId, identity: identity as EntraClientId }
    : { model: "app-registration", tenant: TENANT, identity: identity as EntraClientId }) as EntraIdentityRef;

/** An acquired credential as the Entra token endpoint parses one (its private acquiredCredentialOf is the only builder). */
export const credentialOf = (token: string, expiresInSec = 3600): AcquiredCredential =>
  ({ accessToken: redactSecret(token), expiresInSec: expiresInSec as ExpiresInSec }) as AcquiredCredential;
