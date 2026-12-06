/**
 * Agent onboarding (ADR-0109): property tests of planOnboarding over arbitrary
 * directories (stray scopes, clients, roles, consents, inheritance rules, wrong
 * token versions, unmanaged resources) and arbitrary configurations (either
 * model, any agent, any delegated permissions within each capability's bound,
 * any allowlist), applied to the in-memory Entra, which refuses a wrong order.
 *
 *   - Convergence: Entra accepts every change of the plan, and planning again
 *     plans nothing, so a second run writes nothing.
 *   - Exactness: once applied, Entra holds exactly the target: per resource,
 *     the permissions the generated configuration marks for the agent's
 *     assigned capabilities (computed here from the spec, not by the planner's
 *     consentsOf), Graph with offline_access; no consent for one user; the
 *     same permissions inheritable under agent-id, exactly
 *     the allowlisted clients pre-authorized for the scope, the scope enabled
 *     and admin-only iff the agent delegates, the managed resources' required
 *     delegated permissions exactly the consented ones.
 *   - Preservation: what onboarding does not manage is as it was: other scopes,
 *     other scopes' pre-authorizations, app roles, unmanaged resources'
 *     required access, inheritance and consents, other principals' consents, and under
 *     app-registration all inheritance.
 *   - Faults: a delegating target whose audience has no service principal is
 *     refused audience-principal-missing, never planned.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { audienceUriOf, ENTRA_RESOURCE_APPS, MANAGED_RESOURCES, planOnboarding, type InheritedScopes, type OnboardingTarget } from "../agent-onboarding.js";
import { DELEGABLE_PERMISSIONS } from "../capability-catalog.js";
import type { CapabilityResource } from "../run-authority-contract.js";
import { unwrap } from "./fixtures.js";
import {
  AGENTS,
  CLIENT_APP,
  inMemoryEntra,
  onboardingEnv,
  OTHER_CLIENT_APP,
  permissionId,
  PUBLISHED,
  resourcePrincipalOf,
  SCOPE,
  targetOf,
  type EntraSeed,
  type HeldConsent,
  type HeldPreAuthorization,
  type HeldRequiredAccess,
  type HeldScope,
  type InMemoryEntra,
} from "./onboarding-world.js";

const NEW_SCOPE_ID = permissionId("5c1e0000-0000-4000-8000-00000000beef");
const TARGET_SCOPE_ID = "5c1e0000-0000-4000-8000-0000000000aa";
const OTHER_SCOPE_ID = "5c1e0000-0000-4000-8000-0000000000bb";
const THIRD_CLIENT = "3c1e0000-0000-4000-8000-000000000003";
const UNMANAGED_APP = "00000003-0000-0ff1-ce00-000000000000";
const CLIENTS = [CLIENT_APP, OTHER_CLIENT_APP, THIRD_CLIENT] as const;
const AGENT_IDS = Object.keys(AGENTS) as (keyof typeof AGENTS)[];

const subsetOf = <T>(xs: readonly T[], min = 0) => fc.subarray([...xs], { minLength: min });

// ── The configuration ────────────────────────────────────────────────────────

/** Each built-in capability's resource, as the test states it. */
const RESOURCE_OF: Readonly<Record<keyof typeof DELEGABLE_PERMISSIONS, CapabilityResource>> = {
  "msgraph:mail.send": "graph",
  "msgraph:sites.read": "graph",
  "dynamics:read": "dynamics",
};

/** A configuration and the one agent it onboards (delegating when it delegates any assigned capability, else offboarding), with what Entra must then consent per resource, from the spec alone. */
const targetArb: fc.Arbitrary<{ readonly target: OnboardingTarget; readonly expected: ReadonlyMap<CapabilityResource, readonly string[]> }> = fc
  .record({
    model: fc.constantFrom("agent-id" as const, "app-registration" as const),
    agent: fc.constantFrom(...AGENT_IDS),
    delegated: fc.record(
      Object.fromEntries(
        Object.entries(DELEGABLE_PERMISSIONS).map(([capability, bound]) => [capability, fc.option(subsetOf(bound.permitted, 1), { nil: undefined })]),
      ) as Record<keyof typeof DELEGABLE_PERMISSIONS, fc.Arbitrary<string[] | undefined>>,
    ),
    clients: subsetOf(CLIENTS, 1),
  })
  .map(({ model, agent, delegated, clients }) => {
    const marked = Object.fromEntries(Object.entries(delegated).filter((entry): entry is [string, string[]] => entry[1] !== undefined));
    const env = onboardingEnv({ model, delegated: marked, clients });
    const marking: readonly (keyof typeof DELEGABLE_PERMISSIONS)[] = AGENTS[agent].assigned.filter((capability) => capability in marked);
    const permissionsOn = (resource: CapabilityResource) => marking.filter((c) => RESOURCE_OF[c] === resource).flatMap((c) => marked[c] ?? []);
    const expected = new Map<CapabilityResource, readonly string[]>([
      ["graph", marking.length === 0 ? [] : [...new Set(["offline_access", ...permissionsOn("graph")])]],
      ["dynamics", [...new Set(permissionsOn("dynamics"))]],
    ]);
    return { target: targetOf(env, agent, marking.length > 0 ? "delegate" : "offboard"), expected };
  });

// ── What Entra holds ─────────────────────────────────────────────────────────

const ALL_PUBLISHED = { graph: [...PUBLISHED.graph.keys()], dynamics: [...PUBLISHED.dynamics.keys()] };

const scopeWireArb = (id: string, value: string): fc.Arbitrary<HeldScope> =>
  fc.record({ type: fc.constantFrom("Admin", "User"), isEnabled: fc.boolean(), note: fc.string({ maxLength: 4 }) }).map((rest) => ({ id, value, ...rest }));

const requiredAccessArb: fc.Arbitrary<HeldRequiredAccess[]> = fc
  .record({
    graph: subsetOf([...PUBLISHED.graph.values()]),
    graphRoles: subsetOf(["role-mail", "role-sites"]),
    dynamics: subsetOf([...PUBLISHED.dynamics.values()]),
    unmanaged: subsetOf(["u-1", "u-2"]),
  })
  .map(({ graph, graphRoles, dynamics, unmanaged }) =>
    [
      { resourceAppId: ENTRA_RESOURCE_APPS.graph, resourceAccess: [...graph.map((id) => ({ id, type: "Scope" as const })), ...graphRoles.map((id) => ({ id, type: "Role" as const }))] },
      { resourceAppId: ENTRA_RESOURCE_APPS.dynamics, resourceAccess: dynamics.map((id) => ({ id, type: "Scope" as const })) },
      { resourceAppId: UNMANAGED_APP, resourceAccess: unmanaged.map((id) => ({ id, type: "Scope" as const })) },
    ].filter((entry) => entry.resourceAccess.length > 0),
  );

const inheritedArb = (published: readonly string[]): fc.Arbitrary<InheritedScopes | undefined> =>
  fc.option(
    fc.oneof(
      subsetOf(published).map((scopes): InheritedScopes => ({ kind: "enumerated", scopes })),
      fc.constantFrom<InheritedScopes>({ kind: "other", type: "#microsoft.graph.allAllowedScopes" }, { kind: "other", type: "#microsoft.graph.noScopes" }),
    ),
    { nil: undefined },
  );

/** Whatever the tenant already holds for the target's audience, consistent with what Entra accepts. */
const seedArb = (target: OnboardingTarget): fc.Arbitrary<EntraSeed> =>
  fc
    .record({
      uris: subsetOf([audienceUriOf(target.audience), "https://kept.example"]),
      version: fc.constantFrom(null, 1, 2),
      targetScope: fc.option(scopeWireArb(TARGET_SCOPE_ID, SCOPE), { nil: undefined }),
      otherScope: fc.option(scopeWireArb(OTHER_SCOPE_ID, "other"), { nil: undefined }),
      preAuthorized: fc.array(fc.record({ appId: fc.constantFrom(...CLIENTS), permissionIds: subsetOf([TARGET_SCOPE_ID, OTHER_SCOPE_ID], 1) }), { maxLength: 3 }),
      requiredAccess: requiredAccessArb,
      graphConsent: fc.option(subsetOf(ALL_PUBLISHED.graph, 1), { nil: undefined }),
      dynamicsConsent: fc.option(subsetOf(ALL_PUBLISHED.dynamics, 1), { nil: undefined }),
      foreignConsent: fc.option(subsetOf(ALL_PUBLISHED.graph, 1), { nil: undefined }),
      userConsent: fc.option(fc.record({ resource: fc.constantFrom(...MANAGED_RESOURCES), scopes: subsetOf(ALL_PUBLISHED.graph, 1) }), { nil: undefined }),
      unmanagedConsent: fc.option(subsetOf(["AllSites.Read", "MyFiles.Read"], 1), { nil: undefined }),
      inheritGraph: inheritedArb(ALL_PUBLISHED.graph),
      inheritDynamics: inheritedArb(ALL_PUBLISHED.dynamics),
      inheritUnmanaged: inheritedArb(["AllSites.Read"]),
    })
    .map((s) => {
      const scopes = [s.targetScope, s.otherScope].filter((scope) => scope !== undefined);
      const enabled = new Set(scopes.filter((scope) => scope.isEnabled).map((scope) => scope.id));
      // Entra holds a pre-authorization only for an enabled scope, each client once.
      const byClient = new Map<string, Set<string>>();
      for (const p of s.preAuthorized) for (const id of p.permissionIds) if (enabled.has(id)) byClient.set(p.appId, (byClient.get(p.appId) ?? new Set()).add(id));
      const preAuthorized: HeldPreAuthorization[] = [...byClient].map(([appId, ids]) => ({ appId, permissionIds: [...ids].sort() }));
      const principal = `sp-${target.audience}`;
      const consents: Record<string, HeldConsent> = {
        ...(s.graphConsent === undefined ? {} : { g: { clientId: principal, resourceId: resourcePrincipalOf("graph"), scopes: s.graphConsent } }),
        ...(s.dynamicsConsent === undefined ? {} : { d: { clientId: principal, resourceId: resourcePrincipalOf("dynamics"), scopes: s.dynamicsConsent } }),
        ...(s.foreignConsent === undefined ? {} : { f: { clientId: "sp-foreign", resourceId: resourcePrincipalOf("graph"), scopes: s.foreignConsent } }),
        ...(s.userConsent === undefined
          ? {}
          : { u: { clientId: principal, resourceId: resourcePrincipalOf(s.userConsent.resource), scopes: s.userConsent.scopes, consentType: "Principal" as const } }),
        ...(s.unmanagedConsent === undefined ? {} : { x: { clientId: principal, resourceId: "sp-unmanaged-resource", scopes: s.unmanagedConsent } }),
      };
      const rules = Object.fromEntries(
        [
          [ENTRA_RESOURCE_APPS.graph, s.inheritGraph],
          [ENTRA_RESOURCE_APPS.dynamics, s.inheritDynamics],
          [UNMANAGED_APP, s.inheritUnmanaged],
        ].filter((entry): entry is [string, InheritedScopes] => entry[1] !== undefined),
      );
      return {
        applications: {
          [target.audience]: { identifierUris: s.uris, accessTokenVersion: s.version, scopes, preAuthorized, requiredAccess: s.requiredAccess },
        },
        principals: { [target.audience]: principal },
        consents,
        inheritable: { [`obj-${target.audience}`]: rules },
      };
    });

const worldArb = targetArb.chain(({ target, expected }) => seedArb(target).map((seed) => ({ target, expected, seed })));

// ── Helpers ──────────────────────────────────────────────────────────────────

const snapshot = <T>(x: T): T => structuredClone(x);

const planOf = async (entra: InMemoryEntra, target: OnboardingTarget) => planOnboarding(target, unwrap(await entra.observe(target)), NEW_SCOPE_ID);

/** Plan, apply every change (failing on any refusal), and answer what Entra then holds and the plan after. */
const converge = async (target: OnboardingTarget, seed: EntraSeed) => {
  const entra = inMemoryEntra(seed);
  const before = snapshot({ app: entra.applications.get(target.audience)!, consents: [...entra.consents], inheritable: [...(entra.inheritable.get(`obj-${target.audience}`) ?? [])] });
  const plan = unwrap(await planOf(entra, target));
  for (const change of plan) unwrap(await entra.apply(target, change));
  return { entra, before, plan, after: unwrap(await planOf(entra, target)) };
};

const sorted = (xs: readonly string[]) => [...xs].sort();

const RUNS = { numRuns: 300 };

describe("planOnboarding over arbitrary directories", () => {
  test("convergence: Entra accepts every change, and planning again plans nothing", async () => {
    await fc.assert(
      fc.asyncProperty(worldArb, async ({ target, seed }) => {
        const { after } = await converge(target, seed);
        expect(after).toEqual([]);
      }),
      RUNS,
    );
  });

  test("exactness: Entra then holds exactly the target", async () => {
    await fc.assert(
      fc.asyncProperty(worldArb, async ({ target, expected: wanted, seed }) => {
        const { entra } = await converge(target, seed);
        const app = entra.applications.get(target.audience)!;
        const delegating = target.delegation.kind === "delegate";
        for (const resource of MANAGED_RESOURCES) {
          const grants = [...entra.consents.values()].filter((g) => g.clientId === `sp-${target.audience}` && g.resourceId === resourcePrincipalOf(resource));
          expect(grants.filter((g) => g.consentType === "Principal")).toEqual([]);
          expect(sorted(grants[0]?.scopes ?? [])).toEqual(sorted(wanted.get(resource) ?? []));
          const scopeIds = app.requiredAccess
            .filter((r) => r.resourceAppId === ENTRA_RESOURCE_APPS[resource])
            .flatMap((r) => r.resourceAccess.filter((a) => a.type === "Scope").map((a) => a.id));
          expect(sorted(scopeIds)).toEqual(sorted((wanted.get(resource) ?? []).map((p) => PUBLISHED[resource].get(p)!)));
          if (target.model === "agent-id") {
            const rule = entra.inheritable.get(app.objectId)?.get(ENTRA_RESOURCE_APPS[resource]);
            expect(rule === undefined ? undefined : rule.kind === "enumerated" ? sorted(rule.scopes) : rule).toEqual(
              (wanted.get(resource) ?? []).length === 0 ? undefined : sorted(wanted.get(resource) ?? []),
            );
          }
        }
        const scope = app.scopes.find((s) => s.value === SCOPE);
        const scopeId = scope?.id;
        const holders = app.preAuthorized.filter((p) => scopeId !== undefined && p.permissionIds.includes(scopeId)).map((p) => p.appId);
        expect(sorted(holders)).toEqual(delegating && target.delegation.kind === "delegate" ? sorted(target.delegation.clients) : []);
        if (delegating) {
          expect(scope).toMatchObject({ type: "Admin", isEnabled: true });
          expect(app.identifierUris).toContain(audienceUriOf(target.audience));
          expect(app.accessTokenVersion).toBe(2);
        } else if (scope !== undefined) {
          expect(scope.isEnabled).toBe(false);
        }
      }),
      RUNS,
    );
  });

  test("preservation: what onboarding does not manage is as it was", async () => {
    await fc.assert(
      fc.asyncProperty(worldArb, async ({ target, seed }) => {
        const { entra, before } = await converge(target, seed);
        const app = entra.applications.get(target.audience)!;
        const targetScopeId = before.app.scopes.find((s) => s.value === SCOPE)?.id;
        expect(app.scopes.filter((s) => s.value !== SCOPE)).toEqual(before.app.scopes.filter((s) => s.value !== SCOPE));
        const otherScopesOf = (preAuthorized: readonly HeldPreAuthorization[]) =>
          new Map(
            preAuthorized
              .map((p) => [p.appId, sorted(p.permissionIds.filter((id) => id !== targetScopeId && id !== NEW_SCOPE_ID))] as const)
              .filter(([, ids]) => ids.length > 0),
          );
        expect(otherScopesOf(app.preAuthorized)).toEqual(otherScopesOf(before.app.preAuthorized));
        const rolesAndUnmanaged = (access: readonly HeldRequiredAccess[]) =>
          access.flatMap((r) => r.resourceAccess.filter((a) => a.type === "Role" || r.resourceAppId === UNMANAGED_APP).map((a) => `${r.resourceAppId}/${a.type}/${a.id}`)).sort();
        expect(rolesAndUnmanaged(app.requiredAccess)).toEqual(rolesAndUnmanaged(before.app.requiredAccess));
        expect(app.identifierUris.filter((u) => u !== audienceUriOf(target.audience))).toEqual(
          before.app.identifierUris.filter((u) => u !== audienceUriOf(target.audience)),
        );
        expect(entra.consents.get("f")).toEqual(new Map(before.consents).get("f"));
        expect(entra.consents.get("x")).toEqual(new Map(before.consents).get("x"));
        const rules = entra.inheritable.get(app.objectId) ?? new Map();
        const was = new Map(before.inheritable);
        expect(rules.get(UNMANAGED_APP)).toEqual(was.get(UNMANAGED_APP));
        if (target.model === "app-registration") expect(new Map(rules)).toEqual(was);
      }),
      RUNS,
    );
  });

  test("a delegating target whose audience has no service principal is refused, never planned", async () => {
    await fc.assert(
      fc.asyncProperty(worldArb, async ({ target, seed }) => {
        const entra = inMemoryEntra({ ...seed, principals: {}, consents: {} });
        const plan = await planOf(entra, target);
        if (target.delegation.kind === "delegate") {
          expect(plan).toEqual({ ok: false, error: [{ kind: "audience-principal-missing", audience: target.audience }] });
        } else {
          expect(plan.ok).toBe(true);
        }
      }),
      RUNS,
    );
  });
});
