/**
 * The one builder of a HITL run's lease-fence key (ADR-0060). The queue worker
 * takes its single-flight lock here and the run store guards every write on
 * it, so a store write is fenced only while both name this same key.
 * Tenant-prefixed: under the per-tenant Redis ACL (`~fugue:<tenant>:*`) a host
 * cannot name another tenant's run locks (AD-4 / FR-013 / SC-001).
 */

import type { RunId } from "@fuguejs/framework";
import type { TenantId } from "../../domain/tenant.js";

export const runLeaseKey = (tenant: TenantId, runId: RunId): string => `fugue:${tenant}:hitl:lock:${runId}`;
