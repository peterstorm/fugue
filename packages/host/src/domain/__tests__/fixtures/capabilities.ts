/**
 * Test-only: an admitted capability built the way production builds one,
 * through a parsed one-entry catalog and admittedCapabilityOf, so no test
 * forges the AdmittedCapability brand.
 */

import { admittedCapabilityOf, parseCapabilityCatalog } from "../../capability-catalog.js";
import type { AdmittedCapability, AuthorityMode, CapabilityResource } from "../../run-authority-contract.js";

/** `name` admitted under `authority` against `resource`; a name outside the catalog grammar is a fixture defect. */
export const admitted = (name: string, authority: AuthorityMode = "app", resource: CapabilityResource = "graph"): AdmittedCapability => {
  const catalog = parseCapabilityCatalog({ [name]: { authority, resource } });
  const scope = catalog.ok ? catalog.value.get(name) : undefined;
  if (scope === undefined) throw new Error(`fixture: '${name}' is not a catalog name`);
  return admittedCapabilityOf(scope);
};
