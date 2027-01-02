/**
 * Admin tenant lifecycle API — register / deregister / reconfigure (FR-025,
 * FR-026, FR-028, FR-029, FR-030; SC-008, SC-009, SC-010; US5, US6).
 *
 * Mounted on the supervisor's raw `Bun.serve` listener, not the Hono worker
 * router, so the handler is framework-agnostic: `(Request) => Response`.
 *
 * Authz (FR-026, SC-008): admin token only, through the same
 * `authenticateIdentity` constant-time compare the worker middleware uses;
 * refusals are audited too.
 *
 * Idempotent (SC-009): the registry transitions are idempotent; deregistering an
 * absent or already-deregistered tenant is a 200 no-op.
 *
 * Deregister (FR-029, FR-030, SC-010): tombstone first (new runs stop resolving
 * immediately), then kill the worker and revoke the team token. The footprint is
 * retained for the grace-window purge (`grace-window-purge.ts`).
 *
 * Audit (FR-028, SC-008): every operation, success or refusal, emits exactly
 * one `AuditRecord`.
 */

import { match } from "ts-pattern";
import { authenticateIdentity } from "../../authenticate-identity.js";
import type { AuthDeps } from "../../authenticate-identity.js";
import type { AuthIdentity } from "../../../domain/auth.js";
import { tenantId } from "../../../domain/tenant.js";
import type { TenantId } from "../../../domain/tenant.js";
import { parseTenantConfigBody } from "../../../supervisor/registry/parse-tenant-config.js";
import type { RedisTenantRegistry } from "../../../supervisor/registry/redis-registry-adapter.js";
import type { WorkerLifecyclePort } from "../../../supervisor/lifecycle/spawn-port.js";
import type { TokenStorePort, LogPort } from "../../../ports.js";
import type { AuditPort, AuditAction, AuditActor, AuditOutcome, AuditTenantRef } from "../../../supervisor/audit/audit-port.js";
import { auditRecord, rawAttemptedTenantId } from "../../../supervisor/audit/audit-port.js";
import { discloseHostError, formatHostError } from "../../../domain/host-error.js";
import { logWithoutThrowing } from "../../../diagnostic-logging.js";
import type { HostError } from "../../../domain/host-error.js";

/**
 * Carries no tenant secret: register accepts a secrets reference (AD-6) and
 * revoke acts on the token store and lifecycle, never a secret value.
 */
export interface AdminTenantsDeps {
  readonly auth: AuthDeps;
  readonly registry: RedisTenantRegistry;
  /** `evict` is the immediate worker kill on deregister (FR-029). */
  readonly lifecycle: WorkerLifecyclePort;
  /** `revoke(team)` is the platform token-invalidation half of FR-029. */
  readonly tokenStore: TokenStorePort;
  /** The tenant's own store, which its worker re-authenticates against; revoked with the platform store. */
  readonly tenantTokenStore?: ((tenant: TenantId) => TokenStorePort) | undefined;
  readonly audit: AuditPort;
  readonly now: () => number;
  /** Required: an audit-sink failure degrades to a log line, which must never be dropped. */
  readonly logger: LogPort;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const errorResp = (error: HostError, logger: LogPort): Response => {
  const disclosure = discloseHostError(error);
  if (disclosure.kind === "server-fault") {
    logWithoutThrowing(logger, "error", "[admin/tenants] request failed with a redacted server fault", {
      kind: error.kind,
      detail: disclosure.detail,
    });
  }
  return json(disclosure.status, { ok: false, error: disclosure.message });
};

/** The optional non-secret `X-Fugue-Actor` label; never reads the token. */
const actorFrom = (request: Request): AuditActor => {
  const label = request.headers.get("X-Fugue-Actor") ?? undefined;
  return { kind: "admin", ...(label ? { label } : {}) };
};

const emitAudit = async (
  deps: AdminTenantsDeps,
  actor: AuditActor,
  tenant: AuditTenantRef,
  action: AuditAction,
  outcome: AuditOutcome,
  detail?: string,
): Promise<void> => {
  // The handler owns the never-throw boundary (SC-008): a throwing sink must
  // never turn a 200/401/403 into a 500, so its failure degrades to a log line.
  try {
    await deps.audit.record(
      auditRecord({ actor, timestamp: deps.now(), tenant, action, outcome, ...(detail ? { detail } : {}) }),
    );
  } catch (e) {
    deps.logger.error("[admin/tenants] audit sink threw — audit record dropped (request path unaffected)", {
      tenant,
      action,
      outcome,
      error: e instanceof Error ? e.message : String(e),
    });
  }
};

/**
 * POST (register) and PATCH (reconfigure) share one shape; the caller picks the
 * registry write that matches the audited action. Reconfigure takes effect on
 * the tenant's next worker spawn (AD-5) and fails closed (`tenant-unknown`) for
 * an unknown or deregistered tenant.
 */
const handleConfigWrite = async (
  deps: AdminTenantsDeps,
  actor: AuditActor,
  id: TenantId,
  action: "register" | "reconfigure",
  write: RedisTenantRegistry["register"],
  body: unknown,
): Promise<Response> => {
  const cfgR = parseTenantConfigBody(id, body);
  if (!cfgR.ok) {
    await emitAudit(deps, actor, id, action, "refused", "invalid config");
    return errorResp(cfgR.error, deps.logger);
  }
  const result = await write(cfgR.value, deps.now());
  if (!result.ok) {
    await emitAudit(deps, actor, id, action, "refused", formatHostError(result.error));
    return errorResp(result.error, deps.logger);
  }
  await emitAudit(deps, actor, id, action, "succeeded");
  return json(200, { ok: true, tenant: id, action });
};

/**
 * A revoke-half failure does not undo the tombstone (new-run access is already
 * cut), so the response stays 200 with `revokeComplete`, but the audit records
 * `partial`, never `succeeded` (FR-029, SC-008).
 *
 * The team is read from the committed tombstone, after `deregister`: a
 * pre-tombstone snapshot would race a concurrent mutation and could skip the
 * revoke while reporting success. The team survives active → deregistered, so a
 * missing team after tombstoning a previously active tenant is an invariant
 * violation, treated as a failed revoke. An idempotent no-op has nothing to revoke.
 */
const handleDeregister = async (
  deps: AdminTenantsDeps,
  actor: AuditActor,
  id: TenantId,
): Promise<Response> => {
  const priorStatus = deps.registry.snapshot().entries.get(id)?.status;
  const wasActive = priorStatus === "active";

  const dereg = await deps.registry.deregister(id, deps.now());
  if (!dereg.ok) {
    await emitAudit(deps, actor, id, "deregister", "refused", formatHostError(dereg.error));
    return errorResp(dereg.error, deps.logger);
  }

  const team = deps.registry.snapshot().entries.get(id)?.team;

  const evictR = await deps.lifecycle.evict(id);
  const evictOk = evictR.ok;
  if (!evictOk) {
    deps.logger.warn("[admin/tenants] worker evict during deregister failed (tombstone still in effect)", { tenant: id });
  }
  let tokenOk = true;
  if (team !== undefined && team.length > 0) {
    const platformRevoke = await deps.tokenStore.revoke(team);
    const platformError = platformRevoke.ok ? undefined : formatHostError(platformRevoke.error);
    let tenantRevokeOk = true;
    let tenantError: string | undefined;
    if (deps.tenantTokenStore !== undefined) {
      const tenantRevoke = await deps.tenantTokenStore(id).revoke(team);
      tenantRevokeOk = tenantRevoke.ok;
      if (!tenantRevoke.ok) tenantError = formatHostError(tenantRevoke.error);
    }
    tokenOk = platformRevoke.ok && tenantRevokeOk;
    if (!tokenOk) {
      deps.logger.warn("[admin/tenants] token revoke during deregister failed", {
        tenant: id,
        team,
        platform: platformRevoke.ok,
        tenantStore: tenantRevokeOk,
        ...(platformError !== undefined ? { platformError } : {}),
        ...(tenantError !== undefined ? { tenantError } : {}),
      });
    }
  } else if (wasActive) {
    tokenOk = false;
    deps.logger.error(
      "[admin/tenants] INVARIANT VIOLATION: tombstone of a previously-active tenant carries no team — token revoke SKIPPED, reporting partial (not succeeded)",
      { tenant: id, priorStatus },
    );
  }

  const revokeComplete = evictOk && tokenOk;
  if (revokeComplete) {
    await emitAudit(deps, actor, id, "deregister", "succeeded");
  } else {
    await emitAudit(
      deps,
      actor,
      id,
      "deregister",
      "partial",
      `revoke-incomplete: evict=${evictOk} token=${tokenOk}`,
    );
  }

  return json(200, { ok: true, tenant: id, action: "deregister", footprintRetained: true, revokeComplete });
};

/** `/admin/tenants` or `/admin/tenants/:id`; anything else is not this route. */
const parseAdminTenantsPath = (pathname: string): { isRoute: boolean; idSegment?: string | undefined } => {
  const parts = pathname.replace(/\/+$/, "").split("/").filter((p) => p.length > 0);
  if (parts.length < 2 || parts[0] !== "admin" || parts[1] !== "tenants") return { isRoute: false };
  if (parts.length === 2) return { isRoute: true };
  if (parts.length === 3) return { isRoute: true, idSegment: parts[2] };
  return { isRoute: false };
};

const verbFor = (method: string): AuditAction | undefined =>
  match(method.toUpperCase())
    .with("POST", () => "register" as const)
    .with("DELETE", () => "deregister" as const)
    .with("PATCH", () => "reconfigure" as const)
    .otherwise(() => undefined);

/**
 * `undefined` when the request is not an admin-tenants route, so the supervisor
 * falls through to its proxy path. Authz is enforced here, once, for every verb.
 */
export const handleAdminTenants = async (
  deps: AdminTenantsDeps,
  request: Request,
): Promise<Response | undefined> => {
  const url = new URL(request.url);
  const route = parseAdminTenantsPath(url.pathname);
  if (!route.isRoute) return undefined;

  const action = verbFor(request.method);
  if (action === undefined) {
    return json(405, { ok: false, error: "method not allowed" });
  }

  // Authenticate before touching the body: a pre-auth body parse would be an
  // attack surface and could record an attacker-chosen id. A pre-auth refusal
  // audits only the path id segment ("<none>" on the collection route), and
  // takes no caller-supplied actor label: only an authenticated admin may name
  // the operator (the label is sanitized and bounded by `auditRecord`).
  const unlabeledAdmin: AuditActor = { kind: "admin" };
  const identityResult = await authenticateIdentity(deps.auth, request.headers.get("Authorization") ?? undefined);
  if (!identityResult.ok) {
    await auditRefusal(deps, unlabeledAdmin, route.idSegment, action, "unauthenticated");
    return errorResp(identityResult.error, deps.logger);
  }
  const identity: AuthIdentity = identityResult.value;
  if (identity.kind !== "admin") {
    await auditRefusal(deps, unlabeledAdmin, route.idSegment, action, "non-admin token");
    return json(403, { ok: false, error: "admin access required" });
  }
  const actor = actorFrom(request);

  // After authz, so non-admins never probe id validity. The path id wins; for
  // register/reconfigure it may ride in the body instead.
  const rawId = route.idSegment ?? (await safeReadIdFromBody(request));
  if (rawId === undefined || rawId.length === 0) {
    return json(400, { ok: false, error: "tenant id is required" });
  }
  const idR = tenantId(rawId);
  if (!idR.ok) {
    await emitAudit(deps, actor, rawAttemptedTenantId(rawId), action, "refused", "invalid tenant id");
    return errorResp(idR.error, deps.logger);
  }
  const id = idR.value;

  let body: unknown = undefined;
  if (action === "register" || action === "reconfigure") {
    try {
      body = await request.json();
    } catch {
      await emitAudit(deps, actor, id, action, "refused", "invalid JSON body");
      return json(400, { ok: false, error: "request body must be valid JSON" });
    }
  }

  return match(action)
    .with("register", () => handleConfigWrite(deps, actor, id, "register", (cfg, now) => deps.registry.register(cfg, now), body))
    .with("reconfigure", () =>
      handleConfigWrite(deps, actor, id, "reconfigure", (cfg, now) => deps.registry.reconfigure(cfg, now), body),
    )
    .with("deregister", () => handleDeregister(deps, actor, id))
    .exhaustive();
};

/** The unparsed id is recorded bounded, under the `RawAttemptedTenantId` brand. */
const auditRefusal = async (
  deps: AdminTenantsDeps,
  actor: AuditActor,
  rawId: string | undefined,
  action: AuditAction,
  detail: string,
): Promise<void> => {
  await emitAudit(deps, actor, rawAttemptedTenantId(rawId ?? "<none>"), action, "refused", detail);
};

/** Reads `{ id }` from a clone, so the verb handler can still read the body; undefined on any miss. */
const safeReadIdFromBody = async (request: Request): Promise<string | undefined> => {
  if (request.method.toUpperCase() === "DELETE") return undefined;
  try {
    const clone = request.clone();
    const b = await clone.json();
    if (typeof b === "object" && b !== null && typeof (b as Record<string, unknown>).id === "string") {
      return (b as Record<string, string>).id;
    }
  } catch { // unread-failure: a body with no readable id returns undefined; the caller 400s
    // The caller 400s on a missing id.
  }
  return undefined;
};
