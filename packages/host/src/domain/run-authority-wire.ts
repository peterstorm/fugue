/** The run-store boundary of a run's authority: its wire form, and a parser that refuses every stored record no admission could build. */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { z } from "zod";
import { parseAgentClientId } from "./auth.js";
import type { AgentClientId } from "./auth.js";
import { parseDelegationWindow } from "./delegated-custody.js";
import { parseEntraPrincipal } from "./entra-guid.js";
import { parseRealmSubject } from "./jwt-validation.js";
import type { AdmittedAccess, Initiator, RunAuthority } from "./run-authority-contract.js";
import { accessFromWire, serializeRunAccess } from "./run-access.js";
import type { AccessCorruptReason } from "./run-access.js";

const initiatorWireSchema = z.strictObject({
  realmSub: z.string(),
  entra: z.strictObject({ oid: z.string(), tid: z.string() }),
});

const authorityWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("unbrokered"),
    principal: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("agent") }),
      z.strictObject({ kind: z.literal("user"), initiator: initiatorWireSchema }),
    ]),
    access: z.unknown(),
  }),
  z.strictObject({ kind: z.literal("agent"), agentClientId: z.string(), access: z.unknown() }),
  z.strictObject({ kind: z.literal("user-app"), agentClientId: z.string(), initiator: initiatorWireSchema, access: z.unknown() }),
  z.strictObject({
    kind: z.literal("user-delegated"),
    agentClientId: z.string(),
    initiator: initiatorWireSchema,
    access: z.unknown(),
    delegation: z.unknown(),
  }),
]);

export type RunAuthorityWire = z.input<typeof authorityWireSchema>;
type AuthorityWire = z.output<typeof authorityWireSchema>;
type InitiatorWire = z.output<typeof initiatorWireSchema>;

const initiatorWireOf = ({ realmSub, entra }: Initiator): InitiatorWire => ({ realmSub, entra: { oid: entra.oid, tid: entra.tid } });

export const serializeRunAuthority = (authority: RunAuthority): RunAuthorityWire => {
  const access = serializeRunAccess(authority.access);
  return match<RunAuthority, RunAuthorityWire>(authority)
    .with({ kind: "unbrokered" }, ({ principal }) => ({
      kind: "unbrokered",
      principal: principal.kind === "user" ? { kind: "user", initiator: initiatorWireOf(principal.initiator) } : { kind: "agent" },
      access,
    }))
    .with({ kind: "agent" }, ({ agentClientId }) => ({ kind: "agent", agentClientId, access }))
    .with({ kind: "user-app" }, ({ agentClientId, initiator }) => ({ kind: "user-app", agentClientId, initiator: initiatorWireOf(initiator), access }))
    .with({ kind: "user-delegated" }, ({ agentClientId, initiator, delegation }) => ({
      kind: "user-delegated",
      agentClientId,
      initiator: initiatorWireOf(initiator),
      access,
      delegation: { runDeadlineMs: delegation.runDeadlineMs, custodyExpiresAtMs: delegation.custodyExpiresAtMs },
    }))
    .exhaustive();
};

/**
 * Which check refused a stored authority (IN-30), closed, naming a check and
 * never a value: the access's own (AccessCorruptReason), or
 *
 *   - authority-shape: not an authority record of a known kind with exactly its fields;
 *   - access-kind-mismatch: an authority kind over an access kind it cannot hold;
 *   - agent-client-id: an agent client id parseAgentClientId refuses;
 *   - initiator: a realm subject or an Entra principal its parser refuses;
 *   - delegation-window: a window parseDelegationWindow refuses (INV-8 included).
 */
export type AuthorityCorruptReason =
  | AccessCorruptReason
  | "authority-shape"
  | "access-kind-mismatch"
  | "agent-client-id"
  | "initiator"
  | "delegation-window";

export type AuthorityCorruption = { readonly kind: "authority-corrupt"; readonly reason: AuthorityCorruptReason };

type FromWire<T> = Result<T, AuthorityCorruption>;

const corrupt = (reason: AuthorityCorruptReason): FromWire<never> => err({ kind: "authority-corrupt", reason });

/** The realm subject was verified at admission; here it is only parsed back, never re-verified. */
const initiatorFromWire = ({ realmSub, entra }: InitiatorWire): FromWire<Initiator> => {
  const sub = parseRealmSubject(realmSub);
  const principal = parseEntraPrincipal(entra);
  return sub.ok && principal.ok ? ok({ realmSub: sub.value, entra: principal.value }) : corrupt("initiator");
};

const agentClientIdFromWire = (agentClientId: string): FromWire<AgentClientId> => {
  const parsed = parseAgentClientId(agentClientId);
  return parsed.ok ? parsed : corrupt("agent-client-id");
};

const unbrokeredFromWire = (wire: Extract<AuthorityWire, { readonly kind: "unbrokered" }>, access: AdmittedAccess): FromWire<RunAuthority> => {
  if (access.kind !== "unbrokered") return corrupt("access-kind-mismatch");
  if (wire.principal.kind === "agent") return ok({ kind: "unbrokered", principal: { kind: "agent" }, access });
  const initiator = initiatorFromWire(wire.principal.initiator);
  return initiator.ok ? ok({ kind: "unbrokered", principal: { kind: "user", initiator: initiator.value }, access }) : initiator;
};

const agentFromWire = (wire: Extract<AuthorityWire, { readonly kind: "agent" }>, access: AdmittedAccess): FromWire<RunAuthority> => {
  if (access.kind !== "app") return corrupt("access-kind-mismatch");
  const agentClientId = agentClientIdFromWire(wire.agentClientId);
  return agentClientId.ok ? ok({ kind: "agent", agentClientId: agentClientId.value, access }) : agentClientId;
};

const userAppFromWire = (wire: Extract<AuthorityWire, { readonly kind: "user-app" }>, access: AdmittedAccess): FromWire<RunAuthority> => {
  if (access.kind !== "app") return corrupt("access-kind-mismatch");
  const agentClientId = agentClientIdFromWire(wire.agentClientId);
  if (!agentClientId.ok) return agentClientId;
  const initiator = initiatorFromWire(wire.initiator);
  if (!initiator.ok) return initiator;
  return ok({ kind: "user-app", agentClientId: agentClientId.value, initiator: initiator.value, access });
};

const userDelegatedFromWire = (wire: Extract<AuthorityWire, { readonly kind: "user-delegated" }>, access: AdmittedAccess): FromWire<RunAuthority> => {
  if (access.kind !== "delegating") return corrupt("access-kind-mismatch");
  const agentClientId = agentClientIdFromWire(wire.agentClientId);
  if (!agentClientId.ok) return agentClientId;
  const initiator = initiatorFromWire(wire.initiator);
  if (!initiator.ok) return initiator;
  const delegation = parseDelegationWindow(wire.delegation);
  if (!delegation.ok) return corrupt("delegation-window");
  return ok({ kind: "user-delegated", agentClientId: agentClientId.value, initiator: initiator.value, access, delegation: delegation.value });
};

/** Each authority kind over exactly its access kind: no agent over delegating access, no unbrokered over a RunAccess. */
const authorityFromWire = (wire: AuthorityWire, access: AdmittedAccess): FromWire<RunAuthority> =>
  match<AuthorityWire, FromWire<RunAuthority>>(wire)
    .with({ kind: "unbrokered" }, (w) => unbrokeredFromWire(w, access))
    .with({ kind: "agent" }, (w) => agentFromWire(w, access))
    .with({ kind: "user-app" }, (w) => userAppFromWire(w, access))
    .with({ kind: "user-delegated" }, (w) => userDelegatedFromWire(w, access))
    .exhaustive();

/**
 * The run store's one parser of a run's authority: refuses every record no
 * admission could build, naming the check (never a value), so a schema drift
 * reads apart from a forged principal.
 */
export const parseRunAuthority = (raw: unknown): FromWire<RunAuthority> => {
  const wire = authorityWireSchema.safeParse(raw);
  if (!wire.success) return corrupt("authority-shape");
  const access = accessFromWire(wire.data.access);
  return access.ok ? authorityFromWire(wire.data, access.value) : corrupt(access.error);
};
