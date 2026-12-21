/**
 * SecretsSource port: resolves an opaque `SecretsRef` to a tenant's secrets
 * (AD-6, multi-tenant spec FR-031).
 *
 * This module defines only a type. The supervisor may hold a `SecretsRef` (an
 * inert pointer in registry metadata) but must never import or construct a
 * concrete `SecretsSource`: dereferencing needs the adapter's authority
 * (filesystem read, a Vault token), so no supervisor code path reaches a tenant
 * env-file secret value, not even transiently. The worker bootstrap is the sole
 * wiring site, so the value exists only in worker memory. Enforced by convention,
 * verified end-to-end in T11.
 *
 * Scope: this covers secrets resolved through this port. The Redis ACL credential
 * is a separate, deliberately transient supervisor-side mint handed to the worker
 * via spawn env (see `redis-acl-provisioner.ts`, CREDENTIAL HANDOFF CONTRACT).
 *
 * @satisfies multi-tenant spec FR-005 — the supervisor does not import/construct a `SecretsSource` (convention today, verified e2e in T11); it holds only the inert `SecretsRef`.
 * @satisfies multi-tenant spec FR-006 — tenant env-file secrets resolve only inside the owning worker; no such value transits the supervisor via this port, even transiently.
 * @satisfies multi-tenant spec FR-031 — the per-tenant secrets source is referenced by registry metadata and resolved only within the owning worker.
 * @satisfies multi-tenant spec SC-002 — resolution requires a concrete adapter (filesystem/Vault authority) the supervisor structurally lacks.
 */

import type { Result } from "@fuguejs/framework";
import type { SecretsRef } from "../../domain/tenant.js";
import type { HostError } from "../../domain/host-error.js";

/**
 * A tenant's resolved secrets. Sensitive: every value is a secret. Deliberately a
 * bare record with no wrapper `toString`/`toJSON`; never log values, only key names.
 */
export type ResolvedSecrets = Readonly<Record<string, string>>;

/**
 * Fail-closed (multi-tenant spec FR-006): a missing, unreadable or malformed source
 * is a Left, never a partial or empty map, so "nothing resolved" cannot pass for
 * "no secrets".
 */
export type SecretsSource = (ref: SecretsRef) => Result<ResolvedSecrets, HostError>;
