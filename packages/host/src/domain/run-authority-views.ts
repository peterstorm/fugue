/**
 * What execution reads off an admitted authority: its origin, whom it acts as,
 * a DAG's requirements and each requirement's route. The mint path reads the
 * admitted access only, through routeRequirement (INV-2).
 */

import { runtimeNodeInventory } from "@fuguejs/framework";
import type { DagDef } from "@fuguejs/framework";
import { inBrokeredNamespace } from "./capability-catalog.js";
import type {
  AppAccess,
  BrokeredNamespaces,
  ExecutesAsOfFn,
  OriginOfFn,
  RawCapabilityRequirement,
  RequirementRoute,
  RouteRequirementFn,
  RunAccess,
} from "./run-authority-contract.js";
import { admittedEntryOf } from "./run-access.js";
import { byCodeUnit } from "./code-unit-order.js";
import type { NonEmptyArray } from "./primitives.js";

// ── Execution views ──────────────────────────────────────────────────────────

/** The only RunAuthority → InvocationOrigin derivation (CT-4). */
export const originOf: OriginOfFn = (run) =>
  run.kind === "agent"
    ? { kind: "agent", agentClientId: run.agentClientId }
    : { kind: "user", sub: run.initiator.realmSub, agentClientId: run.agentClientId };

/** `xs`, which its caller's type proves non-empty; an empty one is a defect. */
const atLeastOne = <T>(xs: readonly T[]): NonEmptyArray<T> => {
  const [first, ...rest] = xs;
  if (first === undefined) throw new Error("invariant: a list its type proves non-empty is empty");
  return [first, ...rest];
};

const sortedNames = (entries: ReadonlyMap<string, unknown>): string[] => [...entries.keys()].sort(byCodeUnit);

/** AD-9: who a run acts as, per capability; delegating exactly when the access is. */
export const executesAsOf: ExecutesAsOfFn = (authority) => {
  if (authority.kind === "unbrokered") return { kind: "unbrokered" };
  const agent = authority.agentClientId;
  const asAgent = sortedNames(authority.access.app);
  if (authority.kind !== "user-delegated") return { kind: "app", agent, asAgent };
  const capabilities = atLeastOne(sortedNames(authority.access.delegated));
  return { kind: "delegating", agent, asAgent, onBehalfOf: { initiator: authority.initiator, capabilities } };
};

/** Outer nodes, then each map's children. */
export const requirementsOf = (dag: Pick<DagDef, "nodes">): readonly RawCapabilityRequirement[] =>
  runtimeNodeInventory(dag).nodes.flatMap((node) => node.requires.map((capability): RawCapabilityRequirement => ({ nodeId: node.id, capability })));

// ── The mint path's routing ──────────────────────────────────────────────────

function route(access: AppAccess, brokered: BrokeredNamespaces, name: string): Exclude<RequirementRoute, { readonly kind: "delegated" }>;
function route(access: RunAccess, brokered: BrokeredNamespaces, name: string): RequirementRoute;
function route(access: RunAccess, brokered: BrokeredNamespaces, name: string): RequirementRoute {
  const entry = admittedEntryOf(access, name);
  if (entry !== undefined) {
    return entry.mode === "app"
      ? { kind: "app", capability: entry.capability }
      : { kind: "delegated", capability: entry.capability, permissions: entry.permissions };
  }
  return inBrokeredNamespace(brokered, name) ? { kind: "refused-not-admitted", capability: name } : { kind: "pass-through" };
}

/** By the admitted access only, failing closed on a brokered name it lacks (NFR-010). */
export const routeRequirement: RouteRequirementFn = route;
