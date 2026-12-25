import { tenantId } from "../../domain/tenant.js";
import type { TenantId } from "../../domain/tenant.js";

/** A tenant id through the production parser. Fails the test on an invalid one. */
export const tid = (raw: string): TenantId => {
  const parsed = tenantId(raw);
  if (!parsed.ok) throw new Error(`invalid tenant id in a test: ${raw}`);
  return parsed.value;
};
