/**
 * The one tenant-config parse boundary, shared by the admin HTTP handler and the
 * declarative bootstrap, so a config registered either way yields a
 * byte-identical `ActiveTenantConfig` and a re-seed is a no-op (multi-tenant spec
 * SC-009). Pure; never throws.
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { markSecretsRef } from "../../domain/tenant.js";
import { canonicalTeam, canonicalizeTeamName } from "../../domain/auth.js";
import type { TenantId } from "../../domain/tenant.js";
import { parseEntraClientId } from "../../domain/entra-guid.js";
import { parseTenantConfig, describeTenantConfigFault } from "./tenant-registry.js";
import type { ActiveTenantConfig, TenantConfigBase } from "./tenant-registry.js";
import { tenantConfigInvalid } from "../../domain/host-error.js";
import type { HostError } from "../../domain/host-error.js";

/**
 * A non-string folds to `""` rather than `String(...)`: `{ dagsRoot: 123 }` must be
 * rejected as missing, not accepted as the path `"123"`.
 */
const normalizedField = (
  raw: unknown,
  normalize: (value: string) => string = (value) => value.trim(),
): string => (typeof raw === "string" ? normalize(raw) : "");

/** A non-object resolves to an empty map; any present non-string value is rejected. */
const parseAgentClientIdsByDag = (
  id: TenantId,
  raw: unknown,
): Result<Record<string, string>, HostError> => {
  if (typeof raw !== "object" || raw === null) return ok({});
  const out: Record<string, string> = {};
  for (const [dag, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") {
      return err(
        tenantConfigInvalid(
          `tenant '${id}': keycloakClientMapping.agentClientIdsByDag['${dag}'] must be a string client id`,
        ),
      );
    }
    out[dag] = value;
  }
  return ok(out);
};

/** A blank field is rejected here rather than surfacing later as a worker-spawn failure. */
const parseRequiredField = (
  id: TenantId,
  raw: unknown,
  requirement: string,
  normalize?: (value: string) => string,
): Result<string, HostError> => {
  const value = normalizedField(raw, normalize);
  return value === "" ? err(tenantConfigInvalid(`tenant '${id}': ${requirement}`)) : ok(value);
};

/** A non-number is rejected rather than coerced via `Number(...)` into a valid-looking limit. */
const parseAdmission = (
  id: TenantId,
  adm: Record<string, unknown>,
): Result<TenantConfigBase["admission"], HostError> => {
  if (typeof adm.maxConcurrentRuns !== "number" || typeof adm.maxQueuedRuns !== "number") {
    return err(tenantConfigInvalid(`tenant '${id}': admission.maxConcurrentRuns and admission.maxQueuedRuns are required and must be numbers`));
  }
  return ok({ maxConcurrentRuns: adm.maxConcurrentRuns, maxQueuedRuns: adm.maxQueuedRuns });
};

/** Optional: absent is a tenant without a Teams bot, present must be an application id. */
export const parseTeamsBotAppId = (
  raw: unknown,
): Result<Pick<TenantConfigBase, "teamsBotAppId">, "entra-client-id-invalid"> => {
  if (raw === undefined) return ok({});
  const appId = parseEntraClientId(raw);
  return appId.ok ? ok({ teamsBotAppId: appId.value }) : appId;
};

/** A `TenantConfigFault` is a client error here: `tenant-config-invalid` (400), never `config-invalid` (500). */
const buildTenantConfig = (base: TenantConfigBase): Result<ActiveTenantConfig, HostError> => {
  const parsed = parseTenantConfig(base);
  return parsed.ok
    ? parsed
    : err(tenantConfigInvalid(`tenant '${base.id}': ${describeTenantConfigFault(parsed.error, base.id)}`));
};

/** Fields are parsed in a fixed order, so the first fault is the one reported. */
export const parseTenantConfigBody = (id: TenantId, body: unknown): Result<ActiveTenantConfig, HostError> => {
  if (typeof body !== "object" || body === null) {
    return err(tenantConfigInvalid(`tenant '${id}': request body must be a JSON object`));
  }
  const o = body as Record<string, unknown>;
  const km = (o.keycloakClientMapping ?? {}) as Record<string, unknown>;
  const adm = (o.admission ?? {}) as Record<string, unknown>;
  const agentMapResult = parseAgentClientIdsByDag(id, km.agentClientIdsByDag);
  if (!agentMapResult.ok) return agentMapResult;
  // Every tenant worker requires a secrets reference (multi-tenant spec FR-005).
  const secretsRef = parseRequiredField(id, o.secretsRef, "secretsRef is required (where the worker resolves this tenant's secrets)");
  if (!secretsRef.ok) return secretsRef;
  // The DAG root becomes the worker's DAGS_LOCAL_PATH: it discovers ONLY this team's DAGs.
  const dagsRoot = parseRequiredField(id, o.dagsRoot, "dagsRoot is required (the per-tenant directory the worker discovers DAGs under)");
  if (!dagsRoot.ok) return dagsRoot;
  // The canonical team form is load-bearing: `canAccessDag` compares with `===` and
  // team tokens are stored under it.
  const team = parseRequiredField(id, o.team, "team is required (the canonical team that owns this tenant's DAGs and token)", canonicalizeTeamName);
  if (!team.ok) return team;
  // The per-tenant on-disk mount the grace-window purge reclaims.
  const fsRoot = parseRequiredField(id, o.fsRoot, "fsRoot is required (the per-tenant on-disk mount the worker is confined to)");
  if (!fsRoot.ok) return fsRoot;
  const admission = parseAdmission(id, adm);
  if (!admission.ok) return admission;
  const realm = parseRequiredField(id, km.realm, "keycloakClientMapping.realm is required and must be a non-blank string");
  if (!realm.ok) return realm;
  const clientId = parseRequiredField(id, km.clientId, "keycloakClientMapping.clientId is required and must be a non-blank string");
  if (!clientId.ok) return clientId;
  const teamsBot = parseTeamsBotAppId(o.teamsBotAppId);
  if (!teamsBot.ok) return err(tenantConfigInvalid(`tenant '${id}': teamsBotAppId must be the application id (a GUID) of the tenant's Teams bot`));
  return buildTenantConfig({
    id,
    team: canonicalTeam(team.value),
    keycloakClientMapping: {
      realm: realm.value,
      clientId: clientId.value,
      agentClientIdsByDag: agentMapResult.value,
    },
    fsRoot: fsRoot.value,
    dagsRoot: dagsRoot.value,
    secretsRef: markSecretsRef(secretsRef.value),
    admission: admission.value,
    eagerPin: o.eagerPin === true,
    ...teamsBot.value,
  });
};
