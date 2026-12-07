/**
 * Agent onboarding (ADR-0109): example tests of the pure planner.
 *
 *   - Targets: what each agent's target names (audience per model, delegated
 *     capabilities, tenant), and every refusal, read from the host env through
 *     the production parsers.
 *   - consentsOf: the exact permissions per resource, Graph with offline_access.
 *   - planOnboarding: a fresh tenant, exactness (a permission or client the
 *     configuration does not name is removed), preservation (what onboarding
 *     does not manage is left as it is), offboarding's order, and each fault.
 *     Every plan that is meant to converge is applied to the in-memory Entra,
 *     which refuses a wrong order, and planned again to nothing.
 *
 * The convergence and preservation properties over arbitrary directories are
 * in agent-onboarding.property.test.ts.
 */

import { describe, expect, test } from "bun:test";
import {
  audienceUriOf,
  consentsOf,
  describeChange,
  describeFault,
  describeRefusal,
  ENTRA_RESOURCE_APPS,
  planOnboarding,
  type ObservedDirectory,
  type OnboardingChange,
  type OnboardingTarget,
} from "../agent-onboarding.js";
import { DELEGABLE_PERMISSIONS, loadCapabilityCatalog, CAPABILITY_CATALOG } from "../capability-catalog.js";
import { unwrap } from "./fixtures.js";
import {
  AGENTS,
  blankApplication,
  CLIENT_APP,
  freshTenant,
  inMemoryEntra,
  onboardingEnv,
  OTHER_CLIENT_APP,
  permissionId,
  PUBLISHED,
  resourcePrincipalOf,
  servicePrincipalId,
  SCOPE,
  TENANT,
  targetOf,
  targetsOf,
  type InMemoryEntra,
} from "./onboarding-world.js";

const NEW_SCOPE_ID = permissionId("5c1e0000-0000-4000-8000-00000000beef");

const MAIL_SITES_DYNAMICS = {
  "msgraph:mail.send": ["Mail.Send"],
  "msgraph:sites.read": ["Sites.Read.All"],
  "dynamics:read": ["user_impersonation"],
} as const;

const delegatingEnv = (model: "agent-id" | "app-registration" = "agent-id") => onboardingEnv({ model, delegated: MAIL_SITES_DYNAMICS });

const observed = async (entra: InMemoryEntra, target: OnboardingTarget): Promise<ObservedDirectory> => unwrap(await entra.observe(target));

const planFor = async (entra: InMemoryEntra, target: OnboardingTarget) => planOnboarding(target, await observed(entra, target), NEW_SCOPE_ID);

/** Apply every change of the plan to `entra`, failing the test on a refusal, and answer the plan Entra then needs. */
const applyAndReplan = async (entra: InMemoryEntra, target: OnboardingTarget, plan: readonly OnboardingChange[]) => {
  for (const change of plan) unwrap(await entra.apply(target, change));
  return unwrap(await planFor(entra, target));
};

const kinds = (plan: readonly OnboardingChange[]) => plan.map((c) => c.kind);

// ── Targets ──────────────────────────────────────────────────────────────────

describe("onboardingTargetsOf: each agent's target, read from the host configuration", () => {
  test("under agent-id the audience is the agent's own blueprint; under app-registration its own app", () => {
    const agentId = targetOf(delegatingEnv("agent-id"), "fugue-agent-mail");
    const appRegistration = targetOf(delegatingEnv("app-registration"), "fugue-agent-mail");
    expect(agentId).toMatchObject({ agent: "fugue-agent-mail", tenant: TENANT, model: "agent-id", audience: AGENTS["fugue-agent-mail"].blueprint, scope: SCOPE });
    expect(appRegistration).toMatchObject({ model: "app-registration", audience: AGENTS["fugue-agent-mail"].identity });
  });

  test("a target delegates exactly the assigned capabilities the configuration marks delegated, with their permissions", () => {
    const env = onboardingEnv({ delegated: { "dynamics:read": ["user_impersonation"] } });
    const target = targetOf(env, "fugue-agent-dynamics");
    expect<unknown>(target.delegation).toEqual({
      kind: "delegate",
      clients: [CLIENT_APP],
      capabilities: [{ capability: "dynamics:read", resource: "dynamics", permissions: ["user_impersonation"] }],
    });
  });

  test("--all takes every agent, each as the configuration reads it; --all --offboard only those that delegate nothing", () => {
    const env = onboardingEnv({ delegated: { "msgraph:mail.send": ["Mail.Send"] } });
    expect<unknown>(unwrap(targetsOf(env)).map((t) => [t.agent, t.delegation.kind])).toEqual([
      ["fugue-agent-mail", "delegate"],
      ["fugue-agent-sites", "offboard"],
      ["fugue-agent-dynamics", "offboard"],
    ]);
    expect<unknown>(unwrap(targetsOf(env, { kind: "all" }, "offboard")).map((t) => t.agent)).toEqual(["fugue-agent-sites", "fugue-agent-dynamics"]);
  });

  test("an agent named twice is one target", () => {
    const env = delegatingEnv();
    expect(unwrap(targetsOf(env, { kind: "agents", agents: ["fugue-agent-mail", "fugue-agent-mail"] }))).toHaveLength(1);
  });

  test("no Entra leg is refused entra-unconfigured, naming the missing keys", () => {
    const { ENTRA_TENANT_ID: _t, ENTRA_AGENT_IDENTITIES: _i, ...env } = delegatingEnv();
    expect(targetsOf(env)).toEqual({ ok: false, error: [{ kind: "entra-unconfigured", missing: ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"] }] });
  });

  test("a directory the host would refuse to boot is refused identity-config-invalid", () => {
    const shared = AGENTS["fugue-agent-mail"].blueprint;
    const env = { ...delegatingEnv(), ENTRA_AGENT_BLUEPRINTS: JSON.stringify(Object.fromEntries(Object.keys(AGENTS).map((a) => [a, shared]))) };
    const refused = targetsOf(env);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error[0].kind).toBe("identity-config-invalid");
  });

  test("delegating needs DELEGATED_SCOPE and DELEGATED_CLIENT_APPS; offboarding only DELEGATED_SCOPE", () => {
    const { DELEGATED_CLIENT_APPS: _c, ...noClients } = delegatingEnv();
    const { DELEGATED_SCOPE: _s, ...noScope } = delegatingEnv();
    expect(targetsOf(noClients)).toEqual({ ok: false, error: [{ kind: "delegation-keys-missing", missing: ["DELEGATED_CLIENT_APPS"] }] });
    expect(targetsOf(noScope, { kind: "all" }, "offboard")).toEqual({ ok: false, error: [{ kind: "delegation-keys-missing", missing: ["DELEGATED_SCOPE"] }] });
    const { DELEGATED_CLIENT_APPS: _d, ...offboardNoClients } = onboardingEnv({ delegated: { "msgraph:mail.send": ["Mail.Send"] } });
    expect(unwrap(targetsOf(offboardNoClients, { kind: "all" }, "offboard"))).toHaveLength(2);
  });

  test("--all --offboard against a configuration delegating nothing at all is refused nothing-delegated; naming each agent offboards them", () => {
    const refused = targetsOf(onboardingEnv({}), { kind: "all" }, "offboard");
    expect(refused).toEqual({ ok: false, error: [{ kind: "nothing-delegated" }] });
    expect(!refused.ok && describeRefusal(refused.error[0])).toContain("is CAPABILITY_AUTHORITY set?");
    const named = targetsOf(onboardingEnv({}), { kind: "agents", agents: ["fugue-agent-mail", "fugue-agent-sites", "fugue-agent-dynamics"] }, "offboard");
    expect(unwrap(named).map((t) => t.delegation.kind)).toEqual(["offboard", "offboard", "offboard"]);
  });

  test("an agent outside the directory, or no agent client id at all, is refused agent-unmapped; every one is named", () => {
    const refused = targetsOf(delegatingEnv(), { kind: "agents", agents: ["fugue-agent-mail", "nobody", "bad id!"] });
    expect(refused).toEqual({
      ok: false,
      error: [
        { kind: "agent-unmapped", agent: "nobody" },
        { kind: "agent-unmapped", agent: "bad id!" },
      ],
    });
  });

  test("a named agent that delegates nothing is refused, suggesting its capabilities' standard permissions", () => {
    const refused = targetsOf(onboardingEnv({}), { kind: "agents", agents: ["fugue-agent-dynamics"] });
    expect<unknown>(refused).toEqual({
      ok: false,
      error: [
        {
          kind: "delegates-nothing",
          agent: "fugue-agent-dynamics",
          suggestions: [
            { capability: "dynamics:read", permissions: DELEGABLE_PERMISSIONS["dynamics:read"].standard },
            { capability: "msgraph:sites.read", permissions: DELEGABLE_PERMISSIONS["msgraph:sites.read"].standard },
          ],
        },
      ],
    });
  });

  test("the delegates-nothing suggestion is a CAPABILITY_AUTHORITY the host accepts", () => {
    const refused = targetsOf(onboardingEnv({}), { kind: "agents", agents: ["fugue-agent-dynamics"] });
    if (refused.ok) throw new Error("expected a refusal");
    const line = describeRefusal(refused.error[0]);
    const suggestion = line.slice(line.indexOf("{"));
    expect(loadCapabilityCatalog(CAPABILITY_CATALOG, JSON.parse(suggestion)).ok).toBe(true);
    expect(targetOf({ ...onboardingEnv({}), CAPABILITY_AUTHORITY: suggestion }, "fugue-agent-dynamics").delegation.kind).toBe("delegate");
  });

  test("offboarding an agent the configuration still delegates for is refused still-delegates, naming its capabilities", () => {
    const refused = targetsOf(delegatingEnv(), { kind: "agents", agents: ["fugue-agent-dynamics"] }, "offboard");
    expect<unknown>(refused).toEqual({ ok: false, error: [{ kind: "still-delegates", agent: "fugue-agent-dynamics", capabilities: ["dynamics:read", "msgraph:sites.read"] }] });
  });

  test("--all --offboard with every agent still delegating is refused no-agent-selected; --all with none delegating checks them all", () => {
    expect(targetsOf(delegatingEnv(), { kind: "all" }, "offboard")).toEqual({ ok: false, error: [{ kind: "no-agent-selected" }] });
    expect(unwrap(targetsOf(onboardingEnv({}))).map((t) => t.delegation.kind)).toEqual(["offboard", "offboard", "offboard"]);
  });

  test("an agent assigned a capability the loaded catalog lacks is refused assignment-uncatalogued: its delegation could be stripped", () => {
    const env = { ...delegatingEnv(), AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-mail": ["msgraph:mail.send", "crm:calendar.read"] }) };
    const refused = targetsOf(env, { kind: "agents", agents: ["fugue-agent-mail"] });
    expect<unknown>(refused).toEqual({
      ok: false,
      error: [{ kind: "assignment-uncatalogued", agent: "fugue-agent-mail", capabilities: ["crm:calendar.read"] }],
    });
    expect(!refused.ok && describeRefusal(refused.error[0])).toContain("runFugueOnboardAgent({ catalog })");
    expect(targetsOf(env).ok).toBe(false);
  });
});

// ── Consents ─────────────────────────────────────────────────────────────────

describe("consentsOf: the exact delegated permissions per resource", () => {
  test("Graph carries offline_access beside every Graph capability's permissions, sorted, each once", () => {
    const env = onboardingEnv({ delegated: { "msgraph:sites.read": ["Sites.Selected", "Sites.Read.All"], "dynamics:read": ["user_impersonation"] } });
    expect(consentsOf(targetOf(env, "fugue-agent-dynamics"))).toEqual({
      graph: ["Sites.Read.All", "Sites.Selected", "offline_access"],
      dynamics: ["user_impersonation"],
    });
  });

  test("a Dataverse-only agent still holds Graph offline_access, which on-behalf-of needs", () => {
    const env = onboardingEnv({ delegated: { "dynamics:read": ["user_impersonation"] } });
    expect(consentsOf(targetOf(env, "fugue-agent-dynamics")).graph).toEqual(["offline_access"]);
  });

  test("an offboarding target holds nothing anywhere", () => {
    const target = targetOf(onboardingEnv({}), "fugue-agent-mail", "offboard");
    expect(consentsOf(target)).toEqual({ graph: [], dynamics: [] });
  });
});

// ── Planning ─────────────────────────────────────────────────────────────────

describe("planOnboarding: a fresh tenant", () => {
  test("agent-id: expose the scope, pre-authorize the client, declare access, consent and declare inheritable, in that order", async () => {
    const target = targetOf(delegatingEnv(), "fugue-agent-mail");
    const entra = freshTenant(target);
    const plan = unwrap(await planFor(entra, target));
    expect(kinds(plan)).toEqual(["configure-audience", "pre-authorize", "declare-required-access", "grant-consent", "declare-inheritable"]);
    expect<unknown>(plan[0]).toMatchObject({
      fixes: ["identifier-uri", "token-version", "scope-created"],
      scope: { id: NEW_SCOPE_ID, value: SCOPE },
    });
    expect<unknown>(plan[3]).toMatchObject({ resource: "graph", principal: `sp-${target.audience}`, resourcePrincipal: resourcePrincipalOf("graph"), scopes: ["Mail.Send", "offline_access"] });
    expect(await applyAndReplan(entra, target, plan)).toEqual([]);
    const app = entra.applications.get(target.audience);
    expect(app?.identifierUris).toEqual([audienceUriOf(target.audience)]);
    expect(app?.accessTokenVersion).toBe(2);
    expect(app?.scopes).toEqual([expect.objectContaining({ id: NEW_SCOPE_ID, value: SCOPE, type: "Admin", isEnabled: true })]);
    expect(app?.preAuthorized).toEqual([{ appId: CLIENT_APP, permissionIds: [NEW_SCOPE_ID] }]);
    expect(entra.inheritable.get(app?.objectId ?? "")?.get(ENTRA_RESOURCE_APPS.graph)).toEqual({ kind: "enumerated", scopes: ["Mail.Send", "offline_access"] });
  });

  test("app-registration: the same, with no inheritance", async () => {
    const target = targetOf(delegatingEnv("app-registration"), "fugue-agent-dynamics");
    const entra = freshTenant(target);
    const plan = unwrap(await planFor(entra, target));
    expect(kinds(plan)).toEqual(["configure-audience", "pre-authorize", "declare-required-access", "grant-consent", "grant-consent"]);
    expect(await applyAndReplan(entra, target, plan)).toEqual([]);
  });

  test("a tenant that already agrees plans nothing, however often it is planned", async () => {
    const target = targetOf(delegatingEnv(), "fugue-agent-dynamics");
    const entra = freshTenant(target);
    await applyAndReplan(entra, target, unwrap(await planFor(entra, target)));
    const writes = entra.writes.length;
    expect(unwrap(await planFor(entra, target))).toEqual([]);
    expect(unwrap(await planFor(entra, target))).toEqual([]);
    expect(entra.writes).toHaveLength(writes);
  });
});

describe("planOnboarding: exactness", () => {
  const delegated = async () => {
    const target = targetOf(delegatingEnv(), "fugue-agent-mail");
    const entra = freshTenant(target);
    await applyAndReplan(entra, target, unwrap(await planFor(entra, target)));
    return { target, entra, app: entra.applications.get(target.audience)! };
  };

  test("a permission consented beyond the configuration is removed", async () => {
    const { target, entra } = await delegated();
    const [id, grant] = [...entra.consents.entries()].find(([, g]) => g.resourceId === resourcePrincipalOf("graph"))!;
    grant.scopes = ["offline_access", "Mail.Send", "Mail.ReadWrite"];
    const plan = unwrap(await planFor(entra, target));
    expect<unknown>(plan).toEqual([{ kind: "set-consent", resource: "graph", consent: id, scopes: ["Mail.Send", "offline_access"], added: [], removed: ["Mail.ReadWrite"] }]);
    expect(await applyAndReplan(entra, target, plan)).toEqual([]);
  });

  test("a consent on a resource the agent does not delegate on is revoked", async () => {
    const { target, entra } = await delegated();
    entra.consents.set("stray", { clientId: `sp-${target.audience}`, resourceId: resourcePrincipalOf("dynamics"), scopes: ["user_impersonation"] });
    expect<unknown[]>([...unwrap(await planFor(entra, target))]).toContainEqual({
      kind: "revoke-consent",
      resource: "dynamics",
      consent: "stray",
      grantedTo: "all-users",
      removed: ["user_impersonation"],
    });
  });

  test("a consent for one user on a managed resource is revoked, even of a delegated permission; a tenant-wide one stays", async () => {
    const { target, entra } = await delegated();
    entra.consents.set("one-user", { clientId: `sp-${target.audience}`, resourceId: resourcePrincipalOf("graph"), scopes: ["Mail.Send"], consentType: "Principal" });
    const plan = unwrap(await planFor(entra, target));
    expect<unknown>(plan).toEqual([{ kind: "revoke-consent", resource: "graph", consent: "one-user", grantedTo: "one-user", removed: ["Mail.Send"] }]);
    expect(describeChange(plan[0]!)).toBe("consent on graph for one user: revoke (Mail.Send)");
    expect(await applyAndReplan(entra, target, plan)).toEqual([]);
    expect([...entra.consents.values()].filter((g) => g.resourceId === resourcePrincipalOf("graph"))).toHaveLength(1);
  });

  test("an inheritable rule on an unused resource is withdrawn, and one of another kind is replaced", async () => {
    const { target, entra, app } = await delegated();
    const rules = entra.inheritable.get(app.objectId)!;
    rules.set(ENTRA_RESOURCE_APPS.dynamics, { kind: "enumerated", scopes: ["user_impersonation"] });
    rules.set(ENTRA_RESOURCE_APPS.graph, { kind: "other", type: "#microsoft.graph.allAllowedScopes" });
    const plan = unwrap(await planFor(entra, target));
    expect<unknown>(plan).toEqual([
      { kind: "declare-inheritable", application: app.objectId, resource: "graph", scopes: ["Mail.Send", "offline_access"], exists: true },
      { kind: "withdraw-inheritable", application: app.objectId, resource: "dynamics" },
    ]);
    expect(await applyAndReplan(entra, target, plan)).toEqual([]);
  });

  test("a client pre-authorized for the scope but not allowlisted stops being; its other scopes stay", async () => {
    const { target, entra, app } = await delegated();
    const scopeId = app.scopes[0]!.id;
    app.scopes.push({ id: "other-scope", value: "other", type: "User", isEnabled: true });
    app.preAuthorized.push({ appId: OTHER_CLIENT_APP, permissionIds: [scopeId, "other-scope"] });
    const plan = unwrap(await planFor(entra, target));
    expect<unknown>(plan).toEqual([{ kind: "pre-authorize", application: app.objectId, scopeId, clients: [CLIENT_APP], added: [], removed: [OTHER_CLIENT_APP] }]);
    expect(await applyAndReplan(entra, target, plan)).toEqual([]);
    expect(app.preAuthorized).toEqual([
      { appId: CLIENT_APP, permissionIds: [scopeId] },
      { appId: OTHER_CLIENT_APP, permissionIds: ["other-scope"] },
    ]);
  });

  test("a user-consentable scope is made admin-only, keeping its id and its other properties", async () => {
    const { target, entra, app } = await delegated();
    const scope = app.scopes[0]!;
    app.scopes[0] = { ...scope, type: "User", userConsentDisplayName: "kept" };
    const plan = unwrap(await planFor(entra, target));
    expect(plan).toHaveLength(1);
    expect<unknown>(plan[0]).toEqual({
      kind: "configure-audience",
      application: app.objectId,
      identifierUri: audienceUriOf(target.audience),
      scope: { id: scope.id, value: SCOPE },
      fixes: ["scope-admin-only"],
    });
    expect(await applyAndReplan(entra, target, plan)).toEqual([]);
    expect(app.scopes[0]).toMatchObject({ id: scope.id, type: "Admin", isEnabled: true, userConsentDisplayName: "kept" });
  });

  test("a disabled scope is enabled before its client is pre-authorized again", async () => {
    const { target, entra, app } = await delegated();
    app.preAuthorized = [];
    app.scopes[0] = { ...app.scopes[0]!, isEnabled: false };
    const plan = unwrap(await planFor(entra, target));
    expect(kinds(plan)).toEqual(["configure-audience", "pre-authorize"]);
    expect<unknown>(plan[0]).toMatchObject({ fixes: ["scope-enabled"] });
    expect(await applyAndReplan(entra, target, plan)).toEqual([]);
  });

  test("an identifier URI held in another letter case is the audience's URI: nothing is added", async () => {
    const { target, entra, app } = await delegated();
    app.identifierUris = [audienceUriOf(target.audience).toUpperCase()];
    expect(unwrap(await planFor(entra, target))).toEqual([]);
  });
});

describe("planOnboarding: what onboarding does not manage is left as it is", () => {
  test("other scopes, app roles, other resources' required access, other resources' inheritance and other principals' consents", async () => {
    const target = targetOf(delegatingEnv(), "fugue-agent-sites");
    const unmanaged = "00000003-0000-0ff1-ce00-000000000000";
    const otherScope = { id: "keep-scope", value: "keep", type: "User", isEnabled: true, extra: 1 };
    const appRole = { id: "keep-role", type: "Role" as const };
    const entra = inMemoryEntra({
      applications: {
        [target.audience]: {
          ...blankApplication(),
          identifierUris: ["https://keep.example"],
          scopes: [otherScope],
          requiredAccess: [
            { resourceAppId: unmanaged, resourceAccess: [{ id: "keep-access", type: "Scope" }] },
            { resourceAppId: ENTRA_RESOURCE_APPS.graph, resourceAccess: [appRole] },
          ],
        },
      },
      principals: { [target.audience]: `sp-${target.audience}` },
      consents: { foreign: { clientId: "sp-someone-else", resourceId: resourcePrincipalOf("graph"), scopes: ["Mail.ReadWrite"] } },
      inheritable: { [`obj-${target.audience}`]: { [unmanaged]: { kind: "enumerated", scopes: ["AllSites.Read"] } } },
    });
    expect(await applyAndReplan(entra, target, unwrap(await planFor(entra, target)))).toEqual([]);
    const app = entra.applications.get(target.audience)!;
    expect(app.identifierUris).toEqual(["https://keep.example", audienceUriOf(target.audience)]);
    expect(app.scopes[0]).toEqual(otherScope);
    expect(app.requiredAccess).toContainEqual({ resourceAppId: unmanaged, resourceAccess: [{ id: "keep-access", type: "Scope" }] });
    expect(app.requiredAccess.find((r) => r.resourceAppId === ENTRA_RESOURCE_APPS.graph)?.resourceAccess).toContainEqual(appRole);
    expect(entra.consents.get("foreign")?.scopes).toEqual(["Mail.ReadWrite"]);
    expect(entra.inheritable.get(app.objectId)?.get(unmanaged)).toEqual({ kind: "enumerated", scopes: ["AllSites.Read"] });
  });
});

describe("planOnboarding: offboarding", () => {
  test("withdraws pre-authorization before disabling the scope, then clears access, consent and inheritance", async () => {
    const delegating = targetOf(delegatingEnv(), "fugue-agent-dynamics");
    const entra = freshTenant(delegating);
    await applyAndReplan(entra, delegating, unwrap(await planFor(entra, delegating)));
    const offboarding = targetOf(onboardingEnv({}), "fugue-agent-dynamics", "offboard");
    const plan = unwrap(await planFor(entra, offboarding));
    expect(kinds(plan)).toEqual([
      "pre-authorize",
      "disable-scope",
      "declare-required-access",
      "revoke-consent",
      "revoke-consent",
      "withdraw-inheritable",
      "withdraw-inheritable",
    ]);
    expect<unknown>(plan[1]).toEqual({ kind: "disable-scope", application: entra.applications.get(offboarding.audience)?.objectId, scope: { id: NEW_SCOPE_ID, value: SCOPE } });
    expect(describeChange(plan[1]!)).toBe("audience application: disable the scope");
    expect(await applyAndReplan(entra, offboarding, plan)).toEqual([]);
    const app = entra.applications.get(offboarding.audience)!;
    expect(app.preAuthorized).toEqual([]);
    expect(app.scopes[0]?.isEnabled).toBe(false);
    expect(app.requiredAccess).toEqual([]);
    expect(entra.consents.size).toBe(0);
  });

  test("an audience with nothing delegated, and no service principal, plans nothing", async () => {
    const target = targetOf(onboardingEnv({}), "fugue-agent-mail", "offboard");
    const entra = inMemoryEntra({ applications: { [target.audience]: blankApplication() } });
    expect(unwrap(await planFor(entra, target))).toEqual([]);
  });
});

describe("planOnboarding: faults", () => {
  test("no audience application in the tenant", async () => {
    const target = targetOf(delegatingEnv(), "fugue-agent-mail");
    expect(await planFor(inMemoryEntra(), target)).toEqual({ ok: false, error: [{ kind: "audience-application-missing", audience: target.audience }] });
  });

  test("no service principal for the audience to hold consent, and a resource with none: both named", async () => {
    const target = targetOf(delegatingEnv(), "fugue-agent-dynamics");
    const entra = inMemoryEntra({ applications: { [target.audience]: blankApplication() }, unprovisioned: ["dynamics"] });
    expect(await planFor(entra, target)).toEqual({
      ok: false,
      error: [
        { kind: "audience-principal-missing", audience: target.audience },
        { kind: "resource-principal-missing", resource: "dynamics" },
      ],
    });
  });

  test("a permission the resource does not publish", async () => {
    const target = targetOf(onboardingEnv({ delegated: { "msgraph:mail.send": ["Mail.Send", "Mail.Send.Shared"] } }), "fugue-agent-mail");
    const seen = await observed(freshTenant(target), target);
    const graph = new Map(PUBLISHED.graph);
    graph.delete("Mail.Send.Shared");
    const without: ObservedDirectory = {
      ...seen,
      resources: new Map([...seen.resources, ["graph", { principalId: servicePrincipalId(resourcePrincipalOf("graph")), published: graph }]]),
    };
    expect(planOnboarding(target, without, NEW_SCOPE_ID)).toEqual({
      ok: false,
      error: [{ kind: "permission-unpublished", resource: "graph", permissions: ["Mail.Send.Shared"] }],
    });
  });
});

describe("descriptions name what changes or what to fix, never a credential", () => {
  test("every change of a fresh plan and its offboarding reads as one line", async () => {
    const target = targetOf(delegatingEnv(), "fugue-agent-dynamics");
    const entra = freshTenant(target);
    const plan = unwrap(await planFor(entra, target));
    expect(plan.map(describeChange)).toEqual([
      "audience application: add its api:// identifier URI, issue v2 tokens, expose the delegated scope",
      `pre-authorize ${CLIENT_APP}`,
      "required access: declare exactly the delegated permissions on graph, dynamics",
      "consent on graph: grant Sites.Read.All, offline_access (all users)",
      "consent on dynamics: grant user_impersonation (all users)",
      "inheritable on graph: exactly Sites.Read.All, offline_access",
      "inheritable on dynamics: exactly user_impersonation",
    ]);
  });

  test("faults and refusals", () => {
    expect(describeFault({ kind: "permission-unpublished", resource: "graph", permissions: ["A", "B"] })).toContain("A, B");
    expect(describeRefusal({ kind: "agent-unmapped", agent: "nobody" })).toContain("'nobody'");
    expect(describeRefusal({ kind: "entra-unconfigured", missing: ["ENTRA_TENANT_ID"] })).toContain("ENTRA_TENANT_ID");
  });
});
