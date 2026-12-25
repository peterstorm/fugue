/** Whether the host still grants what a run was admitted with, checked at each resume slice (AD-12, IN-22). */

import { err, ok } from "@fuguejs/framework";
import { classifyCapability, grantOf, resourceOf, samePermissions } from "./capability-catalog.js";
import type { AuthorityGrant, CapabilityClass } from "./capability-catalog.js";
import type {
  AccessEntry,
  AdmittedAccess,
  AuthorityChange,
  AuthorityMode,
  BrokeringNow,
  CapabilityScope,
  CheckAdmittedAuthorityFn,
} from "./run-authority-contract.js";
import { admittedEntryOf } from "./run-access.js";
import { byCodeUnit } from "./code-unit-order.js";

const NOT_BROKERED: CapabilityClass = { kind: "not-brokered" };

const classifiedNow = (now: BrokeringNow, name: string): CapabilityClass =>
  now.kind === "unbrokered" ? NOT_BROKERED : classifyCapability(now.catalog, name);

const grantDriftOf = (name: string, entry: AccessEntry<AuthorityMode>, grant: AuthorityGrant): readonly AuthorityChange[] => {
  if (entry.mode !== grant.mode) return [{ capability: name, change: "mode-changed" }];
  if (entry.mode === "app" || grant.mode === "app" || samePermissions(entry.permissions, grant.permissions)) return [];
  return [{ capability: name, change: "permissions-changed", from: entry.permissions, to: grant.permissions }];
};

const driftOf = (name: string, entry: AccessEntry<AuthorityMode>, scope: CapabilityScope): readonly AuthorityChange[] => {
  const from = entry.capability.resource;
  const to = resourceOf(scope);
  return [
    ...grantDriftOf(name, entry, grantOf(scope)),
    ...(to === from ? [] : [{ capability: name, change: "resource-changed", from, to } as const]),
  ];
};

/** A name neither admitted nor passed through is routeRequirement's concern, not drift. */
const changesOf = (access: AdmittedAccess, now: BrokeringNow, name: string): readonly AuthorityChange[] => {
  const current = classifiedNow(now, name);
  const entry = admittedEntryOf(access, name);
  if (entry !== undefined) {
    return current.kind === "brokered" ? driftOf(name, entry, current.scope) : [{ capability: name, change: "removed" }];
  }
  return access.passThrough.has(name) && current.kind !== "not-brokered" ? [{ capability: name, change: "newly-brokered" }] : [];
};

export const checkAdmittedAuthority: CheckAdmittedAuthorityFn = (access, now, requirements) => {
  const names = [...new Set(requirements.map(({ capability }) => capability))].sort(byCodeUnit);
  const [first, ...rest] = names.flatMap((name) => changesOf(access, now, name));
  return first === undefined ? ok(undefined) : err({ kind: "authority-changed", changes: [first, ...rest] });
};
