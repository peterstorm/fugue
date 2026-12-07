/**
 * What the host requires of a run, read from what it publishes: a DAG's
 * manifest authority block (`GET /dags/:id/manifest`) before a run starts, and
 * a parked run's re-authorization block (`GET /runs/:id`) after. Both answer
 * the same Delegated Presentation: an Entra user token from the tenant,
 * requested for the agent's audience and scope, sent in the one delegated
 * header. When Conditional Access refused what an earlier token led to, the
 * host also names the claims the next token must carry (ADR-0111): in the
 * parked run's block, or in the refusal of a run start or re-authorization
 * (`nextPresentation`). Pure: every body is parsed, never cast, and a body this
 * module cannot read is `unreadable`, naming the field.
 */

import { match, P } from "ts-pattern";
import { z } from "zod";
import { ClaimsChallengeWire, type ClaimsChallenge } from "./claims-challenge.js";
import {
  ClientIdWire,
  DelegatedScopeNameWire,
  TenantIdWire,
  entraScopeOf,
  type DelegatedScopeName,
  type EntraClientId,
  type EntraScope,
  type EntraTenantId,
} from "./entra.js";
import { parseSegment } from "./path-segment.js";
import { err, ok, type Result } from "./result.js";

/** The header a delegated user token travels in, beside the realm token in `Authorization`. */
export const DELEGATED_AUTHORIZATION_HEADER = "X-Fugue-Delegated-Authorization";

/**
 * What a delegating run presents: a user token from `tenant`, for the agent's
 * `audience`, requested for `scope`, and carrying `claims` when Entra asked
 * for them (a step-up).
 */
export type DelegatedPresentation = {
  readonly tenant: EntraTenantId;
  readonly audience: EntraClientId;
  readonly scope: EntraScope;
  readonly claims?: ClaimsChallenge;
};

/** The presentation for `audience` in `tenant`: the one place its Entra scope is built (`api://<audience>/<scope>`). */
const presentationOf = (tenant: EntraTenantId, audience: EntraClientId, scope: DelegatedScopeName, claims?: ClaimsChallenge): DelegatedPresentation => ({
  tenant,
  audience,
  scope: entraScopeOf(audience, scope),
  ...(claims === undefined ? {} : { claims }),
});

/** A run's delegation: none (the header must not be sent), or the presentation it requires. */
export type RunDelegation = { readonly kind: "none" } | { readonly kind: "delegated"; readonly presentation: DelegatedPresentation };

/**
 * Why the host refuses every run of a DAG before reading the caller, as its
 * manifest says: a capability the catalog does not know, a DAG whose agent is
 * not mapped, an agent missing from the Entra directory, or a host whose
 * delegation leg is not configured.
 */
export type ManifestRefusal =
  | { readonly kind: "capability-unknown"; readonly capabilities: readonly string[] }
  | { readonly kind: "agent-client-unmapped" }
  | { readonly kind: "agent-unmapped" }
  | { readonly kind: "delegation-unconfigured" };

/** A deadline as the host states it: epoch milliseconds. */
export type EpochMs = number & { readonly __brand: "EpochMs" };

/** A body that is not the shape the host publishes; `why` names the fields, never their values. */
export type Unreadable = { readonly kind: "unreadable"; readonly why: string };

const unreadable = (error: z.ZodError): Unreadable => ({
  kind: "unreadable",
  why: error.issues.map((issue) => `${issue.path.join(".") || "(body)"}: ${issue.message}`).join("; "),
});

// ── The manifest's authority block ───────────────────────────────────────────

const AudienceWire = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("audience"), audience: ClientIdWire }),
  z.looseObject({ kind: z.literal("agent-unmapped") }),
]);

const DelegatedHeaderWire = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("refused") }),
  z.object({
    kind: z.literal("required"),
    header: z.literal(DELEGATED_AUTHORIZATION_HEADER),
    tenant: TenantIdWire,
    audience: AudienceWire,
    scope: DelegatedScopeNameWire,
  }),
  z.object({ kind: z.literal("delegation-unconfigured") }),
]);

const AuthorityWire = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("unbrokered"), delegatedHeader: DelegatedHeaderWire }),
  z.looseObject({ kind: z.literal("brokered"), delegatedHeader: DelegatedHeaderWire }),
  z.looseObject({ kind: z.literal("capability-unknown"), requirements: z.array(z.looseObject({ capability: z.string() })) }),
  z.looseObject({ kind: z.literal("agent-client-unmapped") }),
]);

const ManifestWire = z.looseObject({ authority: AuthorityWire });

type DelegatedHeaderWire = z.infer<typeof DelegatedHeaderWire>;

const delegationOf = (header: DelegatedHeaderWire): Result<RunDelegation, ManifestRefusal> =>
  match(header)
    .returnType<Result<RunDelegation, ManifestRefusal>>()
    .with({ kind: "refused" }, () => ok({ kind: "none" }))
    .with({ kind: "delegation-unconfigured" }, () => err({ kind: "delegation-unconfigured" }))
    .with({ kind: "required", audience: { kind: "agent-unmapped" } }, () => err({ kind: "agent-unmapped" }))
    .with({ kind: "required", audience: { kind: "audience" } }, ({ tenant, audience: { audience }, scope }) =>
      ok({ kind: "delegated", presentation: presentationOf(tenant, audience, scope) }),
    )
    .exhaustive();

/** A DAG's delegation, from its manifest body; a refusal when the host refuses every run of it. */
export const runDelegationOf = (manifest: unknown): Result<RunDelegation, ManifestRefusal | Unreadable> => {
  const parsed = ManifestWire.safeParse(manifest);
  if (!parsed.success) return err(unreadable(parsed.error));
  return match(parsed.data.authority)
    .returnType<Result<RunDelegation, ManifestRefusal>>()
    .with({ kind: P.union("unbrokered", "brokered") }, ({ delegatedHeader }) => delegationOf(delegatedHeader))
    .with({ kind: "capability-unknown" }, ({ requirements }) =>
      err({ kind: "capability-unknown", capabilities: [...new Set(requirements.map((r) => r.capability))] }),
    )
    .with({ kind: "agent-client-unmapped" }, () => err({ kind: "agent-client-unmapped" }))
    .exhaustive();
};

// ── A parked run's re-authorization block ────────────────────────────────────

/** Where a re-authorization is posted: the host's own `/runs/<id>/delegation` path, `<id>` one path segment (path-segment.ts), never another origin or path. */
export type ReauthorizationEndpoint = `/runs/${string}/delegation`;

/** Where a run stands on re-authorization, from its status (`GET /runs/:id`). */
export type Reauthorization =
  /** The run is in any other state (`queued`, `running`, `completed`, …): nothing to re-authorize. */
  | { readonly kind: "not-awaiting"; readonly status: string }
  /** Parked, but under one second of the run deadline is left: the run fails at its deadline. */
  | { readonly kind: "window-closed"; readonly until: EpochMs }
  /** Parked, but the host cannot take a token for its agent (left the directory, or delegation is dark). */
  | { readonly kind: "refused"; readonly refusal: Extract<ManifestRefusal, { readonly kind: "agent-unmapped" | "delegation-unconfigured" }> }
  /** Parked and open: present a fresh token at `endpoint` before `until`; its presentation names the claims Entra asked for, if any. */
  | {
      readonly kind: "open";
      readonly presentation: DelegatedPresentation;
      readonly endpoint: ReauthorizationEndpoint;
      readonly until: EpochMs;
      readonly nodeId: string;
      readonly capability: string;
      readonly reason: string;
    };

const ENDPOINT = /^\/runs\/([^/]+)\/delegation$/;

const EndpointWire = z
  .string()
  .refine((path) => parseSegment(ENDPOINT.exec(path)?.[1] ?? "") !== undefined, "not the host's own /runs/<id>/delegation path with one plain id segment")
  .transform((path) => path as ReauthorizationEndpoint);

const EpochMsWire = z
  .number()
  .int()
  .nonnegative()
  .transform((ms) => ms as EpochMs);

const ParkedFields = { nodeId: z.string(), capability: z.string(), reason: z.string(), until: EpochMsWire };
const OpenFields = { ...ParkedFields, window: z.literal("open"), header: z.literal(DELEGATED_AUTHORIZATION_HEADER), endpoint: EndpointWire };

/**
 * The block as the host serves it: closed; open naming the agent's audience,
 * with the tenant and scope a token is requested for and the claims Entra
 * asked for, if any; or open over a gap the host can name instead of an
 * audience, which carries no tenant, scope or claims. A `claims` value that is
 * no challenge degrades to none, never an unreadable block: the client still
 * re-authorizes, with a plain sign-in (ADR-0111).
 */
const ReauthorizationWire = z.union([
  z.object({ ...ParkedFields, window: z.literal("closed") }),
  z.object({
    ...OpenFields,
    audience: ClientIdWire,
    tenant: TenantIdWire,
    scope: DelegatedScopeNameWire,
    claims: ClaimsChallengeWire.optional().catch(undefined),
  }),
  z.object({ ...OpenFields, audience: z.looseObject({ kind: z.enum(["agent-unmapped", "delegation-unconfigured"]) }) }),
]);

const RunStatusWire = z.object({ ok: z.literal(true), data: z.looseObject({ status: z.string() }) });
const AwaitingWire = z.object({ ok: z.literal(true), data: z.looseObject({ reauthorization: ReauthorizationWire }) });

/** Where a run stands on re-authorization, from its `GET /runs/:id` body. */
export const reauthorizationOf = (runStatus: unknown): Result<Reauthorization, Unreadable> => {
  const status = RunStatusWire.safeParse(runStatus);
  if (!status.success) return err(unreadable(status.error));
  if (status.data.data.status !== "awaiting-reauthorization") return ok({ kind: "not-awaiting", status: status.data.data.status });
  const awaiting = AwaitingWire.safeParse(runStatus);
  if (!awaiting.success) return err(unreadable(awaiting.error));
  const block = awaiting.data.data.reauthorization;
  if (block.window === "closed") return ok({ kind: "window-closed", until: block.until });
  if (!("tenant" in block)) return ok({ kind: "refused", refusal: { kind: block.audience.kind } });
  return ok({
    kind: "open",
    presentation: presentationOf(block.tenant, block.audience, block.scope, block.claims),
    endpoint: block.endpoint,
    until: block.until,
    nodeId: block.nodeId,
    capability: block.capability,
    reason: block.reason,
  });
};

// ── A refusal that asks for a step-up ────────────────────────────────────────

/** The host's refusal of a presented token whose grant Conditional Access refused, naming the claims Entra asked for. */
const StepUpWire = z.looseObject({
  ok: z.literal(false),
  error: z.literal("run-authority-refused"),
  details: z.looseObject({
    refusal: z.looseObject({ kind: z.literal("delegation-not-established"), reason: z.literal("refused"), claims: ClaimsChallengeWire }),
  }),
});

/**
 * The claims a run start's or a re-authorization's refusal asks the next
 * token to carry: `undefined` for every other answer, including a refusal
 * that names no claims (the user cannot answer it with a step-up).
 */
const stepUpOf = (status: number, body: unknown): ClaimsChallenge | undefined => {
  if (status !== 403) return undefined;
  const parsed = StepUpWire.safeParse(body);
  return parsed.success ? parsed.data.details.refusal.claims : undefined;
};

/**
 * What to present once more after the host answered `status` and `body` to
 * `presentation`: the same presentation stepped up to carry the claims a 403
 * refusal names, or `undefined` for every other answer. A refusal naming no
 * claims, or the claims `presentation` already carried, gets none: the policy
 * is refusing the user, not asking for a missing step, and a second prompt
 * would only be refused again. The caller asks this once per request, so a
 * stepped-up presentation is posted at most once.
 */
export const nextPresentation = (presentation: DelegatedPresentation, status: number, body: unknown): DelegatedPresentation | undefined => {
  const claims = stepUpOf(status, body);
  return claims === undefined || claims === presentation.claims ? undefined : { ...presentation, claims };
};
