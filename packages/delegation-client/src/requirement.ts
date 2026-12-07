/**
 * What the host requires of a run, read from what it publishes: a DAG's
 * manifest authority block (`GET /dags/:id/manifest`) before a run starts, and
 * a parked run's re-authorization block (`GET /runs/:id`) after. Both answer
 * the same Delegated Presentation: an Entra user token from the tenant,
 * requested for the agent's audience and scope, sent in the one delegated
 * header. Pure: every body is parsed, never cast, and a body this module
 * cannot read is `unreadable`, naming the field.
 */

import { match, P } from "ts-pattern";
import { z } from "zod";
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
import { err, ok, type Result } from "./result.js";

/** The header a delegated user token travels in, beside the realm token in `Authorization`. */
export const DELEGATED_AUTHORIZATION_HEADER = "X-Fugue-Delegated-Authorization";

/** What a delegating run presents: a user token from `tenant`, for the agent's `audience`, requested for `scope`. */
export type DelegatedPresentation = {
  readonly tenant: EntraTenantId;
  readonly audience: EntraClientId;
  readonly scope: EntraScope;
};

/** The presentation for `audience` in `tenant`: the one place its Entra scope is built (`api://<audience>/<scope>`). */
const presentationOf = (tenant: EntraTenantId, audience: EntraClientId, scope: DelegatedScopeName): DelegatedPresentation => ({
  tenant,
  audience,
  scope: entraScopeOf(audience, scope),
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

/** Where a re-authorization is posted: the host's own `/runs/<id>/delegation` path, never another origin. */
export type ReauthorizationEndpoint = `/runs/${string}/delegation`;

/** Where a run stands on re-authorization, from its status (`GET /runs/:id`). */
export type Reauthorization =
  /** The run is in any other state (`queued`, `running`, `completed`, …): nothing to re-authorize. */
  | { readonly kind: "not-awaiting"; readonly status: string }
  /** Parked, but under one second of the run deadline is left: the run fails at its deadline. */
  | { readonly kind: "window-closed"; readonly until: EpochMs }
  /** Parked, but the host cannot take a token for its agent (left the directory, or delegation is dark). */
  | { readonly kind: "refused"; readonly refusal: Extract<ManifestRefusal, { readonly kind: "agent-unmapped" | "delegation-unconfigured" }> }
  /** Parked and open: present a fresh token at `endpoint` before `until`. */
  | {
      readonly kind: "open";
      readonly presentation: DelegatedPresentation;
      readonly endpoint: ReauthorizationEndpoint;
      readonly until: EpochMs;
      readonly nodeId: string;
      readonly capability: string;
      readonly reason: string;
    };

/** `.` or `..`, plain or percent-encoded: a segment a URL resolves away, taking the path elsewhere. */
const isDotSegment = (segment: string): boolean => segment.replace(/%2e/gi, ".") === "." || segment.replace(/%2e/gi, ".") === "..";

const EndpointWire = z
  .string()
  .regex(/^\/runs\/[^/?#]+\/delegation$/, "not the host's own /runs/<id>/delegation path")
  .refine((path) => !isDotSegment(path.split("/")[2] ?? ""), "a run id that is a dot segment, which resolves elsewhere")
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
 * with the tenant and scope a token is requested for; or open over a gap the
 * host can name instead of an audience, which carries no tenant or scope.
 */
const ReauthorizationWire = z.union([
  z.object({ ...ParkedFields, window: z.literal("closed") }),
  z.object({ ...OpenFields, audience: ClientIdWire, tenant: TenantIdWire, scope: DelegatedScopeNameWire }),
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
    presentation: presentationOf(block.tenant, block.audience, block.scope),
    endpoint: block.endpoint,
    until: block.until,
    nodeId: block.nodeId,
    capability: block.capability,
    reason: block.reason,
  });
};
