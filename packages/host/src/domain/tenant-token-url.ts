/**
 * A token endpoint where an app signs in at one Entra tenant:
 * `https://<login host>/<tenant>/oauth2/v2.0/token`, the tenant named by its id
 * or by a domain name. The endpoints that several tenants share are none.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { parseDynamicsOrgHost } from "./dynamics-org-host.js";
import { parseEntraTenantId } from "./entra-guid.js";
import type { Brand } from "./primitives.js";

/** Built only by `parseTenantTokenUrl`. */
export type TenantTokenUrl = Brand<string, "TenantTokenUrl">;

/** Shared by all bots, and by all personal Microsoft accounts. The other shared names (common, organizations, consumers) are no domain names. */
const SHARED_TENANTS: readonly string[] = ["botframework.com", "9188040d-6c67-4c5b-b112-36a304b66dad"];

const namesOneTenant = (segment: string): boolean =>
  !SHARED_TENANTS.includes(segment.toLowerCase()) &&
  (parseEntraTenantId(segment).ok || (segment.includes(".") && parseDynamicsOrgHost(segment).ok));

export const parseTenantTokenUrl = (raw: string): Result<TenantTokenUrl, { readonly kind: "not-a-tenant-token-url" }> => {
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  const tenant = url?.pathname.match(/^\/([^/]+)\/oauth2\/v2\.0\/token$/)?.[1];
  return url?.protocol === "https:" && tenant !== undefined && namesOneTenant(tenant) ? ok(raw as TenantTokenUrl) : err({ kind: "not-a-tenant-token-url" });
};
