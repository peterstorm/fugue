/**
 * Cache Keys — pure builders for tenant-and-DAG-namespaced Redis keys.
 *
 * Security invariant (AD-4 / US2 / SC-001): every key is prefixed
 * `fugue:<tenant>:`. A per-tenant Redis ACL user is scoped to
 * `~fugue:<tenant>:*`, which is only sound if no key built here can escape the
 * prefix, so the hard-branded `TenantId` is a required first argument on every
 * builder.
 *
 * @satisfies FR-013 — Per-tenant cache/checkpoint isolation; the dagId-prefixed
 *   scheme sits beneath the tenant prefix, so per-DAG scoping holds within a tenant.
 * @satisfies SC-008 (host spec) — Two DAGs using the same cache key string are
 *   isolated (also across tenants).
 */

import { compositeNodeKey } from "@fuguejs/framework";
import type { DagId, RunId, NodeId, MappedChildScope } from "@fuguejs/framework";

// The one canonical `TenantId` brand, so the supervisor's resolved `Tenant.id` is the type the builders demand.
import type { TenantId } from "./tenant.js";

export type { TenantId };

/** The one place the `fugue:<tenant>:` prefix is spelled; every builder routes through it. */
const tenantPrefix = (t: TenantId): string => `fugue:${t}:`;

/** `fugue:<tenant>:<dagId>:cache:` */
export const cacheKeyPrefix = (tenant: TenantId, dagId: DagId): string =>
  `${tenantPrefix(tenant)}${dagId}:cache:`;

/** `fugue:<tenant>:<dagId>:cache:<key>` */
export const buildCacheKey = (tenant: TenantId, dagId: DagId, key: string): string =>
  `${cacheKeyPrefix(tenant, dagId)}${key}`;

/** `fugue:<tenant>:<dagId>:<runId>:` */
export const checkpointKeyPrefix = (tenant: TenantId, dagId: DagId, runId: RunId): string =>
  `${tenantPrefix(tenant)}${dagId}:${runId}:`;

/**
 * The checkpoint key for a node, optionally addressing a mapped child's node
 * output by map, index and parent execution epoch (composite codec, ADR-0075/0085).
 *
 * Canonical: `fugue:<tenant>:<rootDag>:<run>:<node>` (byte-identical, FR-F1-008).
 * Mapped: `fugue:<tenant>:<rootDag>:<run>:<map>@<node>@<index>@<epoch>`.
 * Structural child DAG identity never rebinds the host's root resource namespace.
 * `@` is outside NodeId's grammar; `$meta`, `$nodes` and `$spend` stay disjoint.
 */
export const buildCheckpointKey = (
  tenant: TenantId,
  dagId: DagId,
  runId: RunId,
  nodeId: NodeId,
  scope?: MappedChildScope,
): string => {
  const address = scope === undefined
    ? nodeId
    : compositeNodeKey(nodeId, {
        namespace: scope.mapNodeId,
        index: scope.index,
        attempt: scope.executionEpoch,
      });
  return `${checkpointKeyPrefix(tenant, dagId, runId)}${address}`;
};

/**
 * `fugue:<tenant>:<dagId>:<runId>:$meta` — the STRING key holding a run's
 * checkpoint metadata (`RunMeta` plus the write time the FR-027 expiry gate is
 * measured from). `$` is outside `NodeId`'s grammar (`[A-Za-z0-9_:-]`), so no
 * node key beneath the same prefix can collide with it.
 */
export const buildCheckpointMetaKey = (tenant: TenantId, dagId: DagId, runId: RunId): string =>
  `${checkpointKeyPrefix(tenant, dagId, runId)}$meta`;

/**
 * `fugue:<tenant>:<dagId>:<runId>:$nodes` — the HASH of a run's readable node
 * entries, keyed by stored node address (bare `nodeId` or the ADR-0075 composite).
 *
 * Why a hash beside the per-node STRING keys: `Checkpointer.load` must return
 * every entry for a run, and `scan` is denied on the worker credential, so the
 * only enumeration that survives the per-tenant ACL is one HGETALL of one key.
 * The string keys stay the write-only `CheckpointWriter`'s byte-identical
 * address space (FR-F1-008); this hash is what a partial fan resumes from.
 */
export const buildCheckpointNodesKey = (tenant: TenantId, dagId: DagId, runId: RunId): string =>
  `${checkpointKeyPrefix(tenant, dagId, runId)}$nodes`;

/**
 * `fugue:<tenant>:<dagId>:<runId>:$spend` — the HASH of a run's durable spend:
 * numeric axes and unpriced-model marker fields, so hydration is one HGETALL and
 * retention one key TTL. `$` keeps it disjoint from every node key.
 */
export const buildSpendKey = (tenant: TenantId, dagId: DagId, runId: RunId): string =>
  `${checkpointKeyPrefix(tenant, dagId, runId)}$spend`;
