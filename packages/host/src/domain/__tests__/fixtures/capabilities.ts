/**
 * Test-only: an admitted capability built the way production builds one,
 * through a parsed one-entry catalog and admittedCapabilityOf, so no test
 * forges the AdmittedCapability brand.
 */

import { admittedCapabilityOf } from "../../capability-catalog.js";
import type { AdmittedCapability, AuthorityMode, CapabilityResource } from "../../run-authority-contract.js";
import { catalogScope } from "../fixtures.js";

/** `name` admitted under `authority` against `resource`; a name the catalog parser refuses fails the fixture with its fault. */
export const admitted = (name: string, authority: AuthorityMode = "app", resource: CapabilityResource = "graph"): AdmittedCapability =>
  admittedCapabilityOf(catalogScope(name, authority, resource));
