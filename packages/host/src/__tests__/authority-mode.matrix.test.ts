/**
 * INV-2 matrix: a capability's authority mode has exactly one source.
 *
 * The owner is `domain/capability-catalog.ts`: `authorityOf` over a
 * `CapabilityScope` that only the catalog mints, from a key of a parsed
 * `CapabilityCatalog`. The owner rows landed in Phase 1; the siblings join
 * this file in the Wave that adds each one:
 *
 *   - the modules beside it that read a run's access (here): admission's access
 *     (run-access.ts), the mint-path route over it (run-authority-views.ts), and
 *     the drift row (run-authority-drift.ts: its admitted-authority check reports
 *     mode-changed, and resource-changed (IN-22), for exactly the entries whose
 *     owner answer changed between two catalogs)
 *   - the capability-authority adapter: the mint path over a run the real
 *     admission admitted
 *   - `http/handlers/manifest.ts`: the published per-capability modes
 *
 * Every sibling row asserts the sibling reports the owner's answer for every
 * generated scope, so an owner that invents a mode (a mutant answering "app")
 * fails here. The owner rows pin the owner's own surface: the parse that mints
 * scopes, the classification that hands them out, and the namespace rule that
 * refuses a brokered-namespace requirement without a key, or one spelling a
 * brokered namespace in another case, with whitespace or with invisible
 * (format, control, default-ignorable) characters, `capability-unknown`
 * instead of passing it through.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { match } from "ts-pattern";
import { dagId, err, nodeId, ok, runId, type Capability } from "@fuguejs/framework";
import { createCapabilityAuthority } from "../adapters/capability-authority.js";
import type { AgentClientId } from "../domain/auth.js";
import { brokeringOf, planAuthorityLegs } from "../domain/authority-legs.js";
import type {
  AcquiredCredential,
  AuditPort,
  EntraIdentityRef,
  ExpiresInSec,
  FederatedAssertion,
} from "../domain/capability-authority-contract.js";
import { parseHostConfig } from "../domain/config.js";
import { openDelegationWindow } from "../domain/delegated-custody.js";
import { parseCustodySeconds } from "../domain/__tests__/fixtures/custody-seconds.js";
import { durationOfMs, epochMsOf } from "../domain/duration.js";
import { redactSecret } from "../domain/redacted-secret.js";
import { boundAs } from "../domain/__tests__/fixtures/admitted-run.js";
import { accessOf } from "../domain/run-access.js";
import { checkAdmittedAuthority } from "../domain/run-authority-drift.js";
import { planRunAuthority } from "../domain/run-authority.js";
import { routeRequirement } from "../domain/run-authority-views.js";
import { manifestAuthorityOf } from "../domain/manifest-authority.js";
import type { LogPort } from "../ports.js";
import { createCapturingAuditSink } from "./acceptance/support/capturing-sinks.js";
import { orgHostOf } from "../domain/__tests__/fixtures.js";
import {
  BUILT_IN_BROKERED_NAMESPACES,
  CAPABILITY_CATALOG,
  DELEGABLE_PERMISSIONS,
  admittedCapabilityOf,
  authorityOf,
  brokeredNamespacesOf,
  classifyCapabilities,
  delegableOf,
  classifyCapability,
  grantOf,
  inBrokeredNamespace,
  loadCapabilityCatalog,
  parseCapabilityCatalog,
  resourceOf,
} from "../domain/capability-catalog.js";
import type {
  AdmittedAccess,
  BoundAuthority,
  BrokeredRunAuthority,
  EntraClientId,
  AuthorityChange,
  AuthorityLegs,
  AuthorityMode,
  CapabilityCatalog,
  CapabilityResource,
  CapabilityScope,
  DelegatedPermissions,
  EntraObjectId,
  EntraTenantId,
  RawCapabilityRequirement,
  RealmSubject,
  RunAccess,
} from "../domain/run-authority-contract.js";

// ── Generated catalogs: delegated entries and catalogs omitting a built-in namespace ──

type RawEntry = { readonly authority: AuthorityMode; readonly resource: CapabilityResource; readonly permissions?: readonly string[] };

/**
 * An entry under `authority`: a delegated one names `permissions` (ADR-0106),
 * by default the one these mode properties need; a built-in capability passes
 * permissions its handle can use (ADR-0109).
 */
const entryOf = (authority: AuthorityMode, resource: CapabilityResource, permissions: readonly string[] = ["User.Read"]): RawEntry =>
  authority === "delegated" ? { authority, resource, permissions } : { authority, resource };
type RawCatalog = Readonly<Record<string, RawEntry>>;

const modeArb: fc.Arbitrary<AuthorityMode> = fc.constantFrom("app", "delegated");
const resourceArb: fc.Arbitrary<CapabilityResource> = fc.constantFrom("graph", "dynamics");
const namespaceArb = fc.oneof(fc.constantFrom(...BUILT_IN_BROKERED_NAMESPACES), fc.constantFrom("crm", "erp-2", "x"));
const operationArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,8}$/);
// Outside the code catalog: a built-in capability's delegated permissions are bounded (ADR-0109), which these mode properties do not model.
const nameArb = fc
  .tuple(namespaceArb, operationArb)
  .map(([ns, op]) => `${ns}:${op}`)
  .filter((name) => delegableOf(name) === undefined);

const catalogArb: fc.Arbitrary<RawCatalog> = fc
  .uniqueArray(fc.tuple(nameArb, fc.tuple(modeArb, resourceArb).map(([mode, resource]) => entryOf(mode, resource))), {
    selector: ([name]) => name,
    maxLength: 10,
  })
  .map((entries) => Object.fromEntries(entries));

/** A generated catalog, then the same catalog with one built-in namespace's keys removed. */
const catalogOmittingArb = fc
  .tuple(catalogArb, fc.constantFrom(...BUILT_IN_BROKERED_NAMESPACES))
  .map(([raw, omitted]) => ({
    raw: Object.fromEntries(Object.entries(raw).filter(([key]) => !key.startsWith(`${omitted}:`))),
    omitted,
  }));

const parsed = (raw: unknown): CapabilityCatalog => {
  const result = parseCapabilityCatalog(raw);
  if (!result.ok) throw new Error(`expected a valid catalog: ${JSON.stringify(result.error)}`);
  return result.value;
};

const requirementsOf = (names: readonly string[]): RawCapabilityRequirement[] =>
  names.map((capability, i) => ({ nodeId: nodeId(`n${i}`), capability }));

/** A string of code points: keeps invisible characters visible in this source. */
const cp = (...points: readonly number[]): string => String.fromCodePoint(...points);

/** Each row classifies as stated, alone and in one inventory, which refuses exactly the unknown rows. */
const expectClassified = (
  catalog: CapabilityCatalog,
  rows: ReadonlyArray<readonly [string, "unknown" | "not-brokered"]>,
): void => {
  for (const [name, kind] of rows) {
    expect([name, classifyCapability(catalog, name).kind]).toEqual([name, kind]);
  }
  const requirements = requirementsOf(rows.map(([name]) => name));
  expect<unknown>(classifyCapabilities(catalog, requirements)).toEqual({
    ok: false,
    error: requirements.filter((_, i) => rows[i]![1] === "unknown"),
  });
};

// ── Owner rows ───────────────────────────────────────────────────────────────

describe("INV-2 owner: authorityOf is the one source of a capability's mode", () => {
  it("every scope classification hands out reports its parsed entry's mode and resource", async () => {
    await fc.assert(
      fc.property(catalogArb, (raw) => {
        const catalog = parsed(raw);
        for (const [name, entry] of Object.entries(raw)) {
          const cls = classifyCapability(catalog, name);
          expect(cls.kind).toBe("brokered");
          if (cls.kind !== "brokered") return;
          expect<string>(cls.scope.name).toBe(name);
          expect(authorityOf(cls.scope)).toBe(entry.authority);
          expect(resourceOf(cls.scope)).toBe(entry.resource);
          const admitted = admittedCapabilityOf(cls.scope);
          expect<unknown>({ name: admitted.name, resource: admitted.resource }).toEqual({ name, resource: entry.resource });
          expect(Object.keys(admitted).sort()).toEqual(["name", "resource"]);
        }
      }),
    );
  });

  it("classifyCapabilities admits exactly the catalog's keys, each under the owner's mode", async () => {
    await fc.assert(
      fc.property(catalogArb, (raw) => {
        const catalog = parsed(raw);
        const names = [...Object.keys(raw), "http", "llm", "mycorp:widget"];
        const result = classifyCapabilities(catalog, requirementsOf(names));
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect<unknown>(result.value.map((r) => r.scope.name)).toEqual(Object.keys(raw));
        expect(result.value.map((r) => r.nodeId)).toEqual(Object.keys(raw).map((_, i) => nodeId(`n${i}`)));
        expect(result.value.map((r) => authorityOf(r.scope))).toEqual(Object.values(raw).map((e) => e.authority));
      }),
    );
  });

  it("a catalog omitting a built-in namespace refuses that namespace's requirements capability-unknown, never passes them through", async () => {
    await fc.assert(
      fc.property(catalogOmittingArb, operationArb, ({ raw, omitted }, op) => {
        const catalog = parsed(raw);
        const missing = `${omitted}:${op}`;
        expect(classifyCapability(catalog, missing)).toEqual({ kind: "unknown", capability: missing });
        const requirements = requirementsOf([...Object.keys(raw), missing, "http"]);
        expect(classifyCapabilities(catalog, requirements)).toEqual({
          ok: false,
          error: [requirements[Object.keys(raw).length]!],
        });
      }),
    );
  });

  it("every existing capability is app, through the same parser", () => {
    const catalog = parsed(CAPABILITY_CATALOG);
    expect(Object.fromEntries([...catalog].map(([name, scope]) => [name, [authorityOf(scope), resourceOf(scope)]]))).toEqual({
      "msgraph:mail.send": ["app", "graph"],
      "msgraph:sites.read": ["app", "graph"],
      "dynamics:read": ["app", "dynamics"],
    });
  });
});

describe("INV-2 owner: no scope exists without a declared mode", () => {
  it("refuses every entry without a mode or with a mode outside app | delegated, naming it", () => {
    expect(
      parseCapabilityCatalog({
        "msgraph:a": { resource: "graph" },
        "msgraph:b": { authority: "user", resource: "graph" },
        "msgraph:c": { authority: "delegated", resource: "graph", permissions: ["User.Read"] },
      }),
    ).toEqual({
      ok: false,
      error: [
        { kind: "authority-missing", capability: "msgraph:a" },
        { kind: "authority-unknown", capability: "msgraph:b" },
      ],
    });
  });

  it("refuses a missing or unknown resource and a malformed key, every fault reported", () => {
    expect(
      parseCapabilityCatalog({
        "msgraph:a": { authority: "app" },
        "msgraph:b": { authority: "app", resource: "files" },
        "no-colon": { authority: "app", resource: "graph" },
        "dynamics:c": "app",
      }),
    ).toEqual({
      ok: false,
      error: [
        { kind: "resource-missing", capability: "msgraph:a" },
        { kind: "resource-unknown", capability: "msgraph:b" },
        { kind: "scope-malformed", capability: "no-colon" },
        { kind: "authority-missing", capability: "dynamics:c" },
        { kind: "resource-missing", capability: "dynamics:c" },
      ],
    });
  });

  it("refuses a source that is not a record", () => {
    for (const raw of [null, undefined, [], "x"]) {
      expect(parseCapabilityCatalog(raw)).toEqual({ ok: false, error: [{ kind: "catalog-not-a-record" }] });
    }
  });

  it("refuses an object source that is not a plain object, whatever entries it carries", () => {
    const entries = { "msgraph:a": { authority: "delegated", resource: "graph", permissions: ["User.Read"] } } as const;
    for (const raw of [new Map(Object.entries(entries)), new Date(0), Object.create(entries), Object.assign(Object.create({}), entries)]) {
      expect(parseCapabilityCatalog(raw)).toEqual({ ok: false, error: [{ kind: "catalog-not-a-record" }] });
    }
    const bare: Record<string, unknown> = Object.assign(Object.create(null), entries);
    const scope = parsed(bare).get("msgraph:a");
    expect(scope && authorityOf(scope)).toBe("delegated");
    expect(parseCapabilityCatalog({ "msgraph:a": new Map(Object.entries(entries["msgraph:a"])) })).toEqual({
      ok: false,
      error: [
        { kind: "authority-missing", capability: "msgraph:a" },
        { kind: "resource-missing", capability: "msgraph:a" },
      ],
    });
  });

  it("the boot entry reports the faults as capability-catalog-invalid", () => {
    expect(loadCapabilityCatalog({ "msgraph:a": { resource: "graph" } })).toEqual({
      ok: false,
      error: { kind: "capability-catalog-invalid", faults: [{ kind: "authority-missing", capability: "msgraph:a" }] },
    });
    const loaded = loadCapabilityCatalog({ "msgraph:a": { authority: "delegated", resource: "graph", permissions: ["User.Read"] } });
    expect(loaded.ok && authorityOf(loaded.value.get("msgraph:a")!)).toBe("delegated");
  });
});

describe("INV-2 owner: a parsed catalog's modes cannot be rewritten", () => {
  it("set, delete and clear throw, nothing can be written on the catalog, a scope or a definition, and authorityOf is unchanged", async () => {
    await fc.assert(
      fc.property(catalogArb, nameArb, modeArb, (raw, name, mode) => {
        const catalog = parsed(raw);
        const writable = catalog as unknown as Map<string, unknown>;
        const scope = { name, definition: { authority: mode, resource: "graph" } };
        expect(() => writable.set(name, scope)).toThrow(TypeError);
        expect(() => writable.delete(name)).toThrow(TypeError);
        expect(() => writable.clear()).toThrow(TypeError);
        expect(Reflect.set(catalog, "get", () => scope)).toBe(false);
        for (const owned of catalog.values()) {
          expect(Reflect.set(owned.definition, "authority", mode)).toBe(false);
          expect(Reflect.set(owned, "definition", scope.definition)).toBe(false);
          expect(Reflect.set(owned, "name", name)).toBe(false);
        }
        expect(catalog.size).toBe(Object.keys(raw).length);
        for (const [key, entry] of Object.entries(raw)) {
          expect<string | undefined>(catalog.get(key)?.name).toBe(key);
          expect(authorityOf(catalog.get(key)!)).toBe(entry.authority);
        }
      }),
    );
  });
});

describe("INV-2 owner: the one brokered-namespace rule", () => {
  it("brokered namespaces are the built-ins plus every catalog key's prefix", () => {
    expect([...brokeredNamespacesOf(parsed({}))].sort()).toEqual(["dynamics", "msgraph"]);
    const catalog = parsed({ "crm:read": { authority: "delegated", resource: "dynamics", permissions: ["user_impersonation"] } });
    expect([...brokeredNamespacesOf(catalog)].sort()).toEqual(["crm", "dynamics", "msgraph"]);
    expect(classifyCapability(catalog, "crm:write")).toEqual({ kind: "unknown", capability: "crm:write" });
  });

  it("a name is in a brokered namespace exactly when its prefix before the colon is one", () => {
    const namespaces = brokeredNamespacesOf(parsed({ "crm:read": { authority: "app", resource: "dynamics" } }));
    const rows: ReadonlyArray<readonly [string, boolean]> = [
      ["msgraph:x", true],
      ["dynamics:x", true],
      ["crm:x", true],
      ["msgraph:", true],
      ["msgraph", false],
      ["msgraphx:y", false],
      ["crmx:y", false],
      ["http", false],
      ["mycorp:widget", false],
    ];
    for (const [name, expected] of rows) {
      expect([name, inBrokeredNamespace(namespaces, name)]).toEqual([name, expected]);
      expect(classifyCapability(parsed({}), name).kind).toBe(name.startsWith("msgraph:") || name.startsWith("dynamics:") ? "unknown" : "not-brokered");
    }
  });

  it("a case or whitespace variant of a brokered namespace is refused capability-unknown, never passed through", () => {
    const catalog = parsed(CAPABILITY_CATALOG);
    expectClassified(catalog, [
      ["MSGRAPH:mail.send", "unknown"],
      ["Dynamics:read", "unknown"],
      [" msgraph:mail.send", "unknown"],
      ["msgraph\t:mail.send", "unknown"],
      ["\n msgraph  :sites.read", "unknown"],
      ["ms graph:x", "unknown"],
      ["ＭＳＧＲＡＰＨ:mail.send", "unknown"],
      ["dynamics：read", "unknown"],
      ["MSGRAPH", "not-brokered"],
      ["msgraphs", "not-brokered"],
      ["dynamics1", "not-brokered"],
      ["MyCorp:Widget", "not-brokered"],
      [":mail.send", "not-brokered"],
    ]);
  });

  it("an invisible format, control or default-ignorable character in a brokered namespace is refused capability-unknown, never passed through", () => {
    const catalog = parsed(CAPABILITY_CATALOG);
    expectClassified(catalog, [
      [`msgraph${cp(0x200b)}:mail.send`, "unknown"], // zero-width space (Cf)
      [`ms${cp(0xad)}graph:mail.send`, "unknown"], // soft hyphen (Cf)
      [`${cp(0x2060)}dynamics:read`, "unknown"], // word joiner (Cf)
      [`msgraph${cp(0xe0041)}:sites.read`, "unknown"], // tag letter (Cf, astral)
      [`msgraph${cp(0x600)}:x`, "unknown"], // Arabic number sign (Cf, not default-ignorable)
      [`ms${cp(0x34f)}graph:x`, "unknown"], // combining grapheme joiner (Mn, default-ignorable)
      [`msgraph${cp(0x3164)}:x`, "unknown"], // Hangul filler (Lo, default-ignorable)
      [`msgraph${cp(0x85)}:x`, "unknown"], // next line (Cc, outside \s)
      [`MSGRAPH${cp(0x200d)} :mail.send`, "unknown"],
      [`my${cp(0x200b)}corp:widget`, "not-brokered"],
      [`${cp(0x200b)}:x`, "not-brokered"],
      [`msgraph${cp(0x200b)}`, "not-brokered"],
    ]);
  });

  it("over generated catalogs, a built-in namespace carrying invisible characters is refused capability-unknown", async () => {
    const invisibleArb = fc
      .constantFrom(0xad, 0x200b, 0x200d, 0x2060, 0x202e, 0xfeff, 0x600, 0x34f, 0xfe0f, 0x3164, 0x0, 0x85, 0xe0041)
      .map((point) => cp(point));
    await fc.assert(
      fc.property(
        catalogOmittingArb,
        fc.constantFrom(...BUILT_IN_BROKERED_NAMESPACES),
        operationArb,
        fc.nat(),
        invisibleArb,
        ({ raw }, builtIn, op, at, invisible) => {
          const cut = at % (builtIn.length + 1);
          const variant = `${builtIn.slice(0, cut)}${invisible}${builtIn.slice(cut)}:${op}`;
          expect(classifyCapability(parsed(raw), variant)).toEqual({ kind: "unknown", capability: variant });
        },
      ),
    );
  });

  it("over generated catalogs, an upper-cased or padded brokered namespace never classifies brokered or not-brokered", async () => {
    const paddingArb = fc.constantFrom("", " ", "\t", "  ", "　");
    await fc.assert(
      fc.property(catalogOmittingArb, fc.constantFrom(...BUILT_IN_BROKERED_NAMESPACES), operationArb, paddingArb, paddingArb, ({ raw }, builtIn, op, before, after) => {
        const catalog = parsed(raw);
        for (const variant of [`${before}${builtIn.toUpperCase()}${after}:${op}`, `${before} ${builtIn}${after}:${op}`]) {
          expect(classifyCapability(catalog, variant)).toEqual({ kind: "unknown", capability: variant });
        }
      }),
    );
  });
});

// ── Sibling rows: run-access.ts, run-authority-views.ts and run-authority-drift.ts (admission's access, the route, the drift check) ──

const ISSUER = "https://kc.example.com/realms/fugue-platform";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const AGENT = "fugue-agent-0" as AgentClientId;
const DAG = dagId("dag-0");

/** A delegating topology, planned the way the host plans it: env strings through parseHostConfig, then planAuthorityLegs. */
const LEGS: AuthorityLegs = (() => {
  const config = parseHostConfig({
    DAGS_REPO_URL: "https://example.com/dags.git",
    REDIS_URL: "redis://localhost:6379",
    ADMIN_TOKEN: "0123456789abcdef-admin-token",
    ANTHROPIC_API_KEY: "sk-ant-test",
    AGENT_CLIENT_MAP: JSON.stringify({ "dag-0": AGENT }),
    ENTRA_TENANT_ID: TENANT,
    ENTRA_AGENT_IDENTITIES: JSON.stringify({ [AGENT]: "a1a1a1a1-0000-4000-8000-000000000002" }),
    ENTRA_IDENTITY_MODEL: "app-registration",
    DELEGATED_CUSTODY_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.from(new Uint8Array(32).fill(3)).toString("base64") } }),
    DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
    DELEGATED_SCOPE: "access_agent",
  });
  if (!config.ok) throw new Error(`fixture config invalid: ${JSON.stringify(config.error)}`);
  const legs = planAuthorityLegs(config.value, ISSUER);
  if (!legs.ok) throw new Error(`fixture legs refused: ${JSON.stringify(legs.error)}`);
  return legs.value;
})();

const USER = {
  kind: "user",
  sub: "realm-user-0" as RealmSubject,
  azp: "fugue-portal",
  entra: { oid: "0b0b0b0b-0000-4000-8000-000000000004" as EntraObjectId, tid: TENANT as EntraTenantId },
} as const;

/** Whether a generated catalog declares any of `names` delegated, read from the generated entries. */
const declaresDelegated = (raw: RawCatalog, names: readonly string[]): boolean =>
  names.some((name) => raw[name]?.authority === "delegated");

/** The access the real admission (pass 1) admits for `names` under `raw`: a user run, presenting a token exactly when a mode is delegated. */
const admittedAccess = (raw: RawCatalog, names: readonly string[]): RunAccess => {
  const step = planRunAuthority({
    dagId: DAG,
    identity: USER,
    agent: { kind: "mapped", agentClientId: AGENT },
    requirements: requirementsOf(names),
    brokering: brokeringOf(ISSUER, LEGS, parsed(raw)),
    header: declaresDelegated(raw, names) ? { kind: "present", token: redactSecret("t") } : { kind: "absent" },
  });
  if (!step.ok) throw new Error(`expected admission: ${JSON.stringify(step.error)}`);
  const access: AdmittedAccess = step.value.kind === "decided" ? step.value.plan.access : step.value.pending.access;
  if (access.kind === "unbrokered") throw new Error("a brokered host admitted unbrokered access");
  return access;
};

/** Every admitted entry of an access, by name. */
const entriesOf = (access: RunAccess): ReadonlyMap<string, { readonly mode: AuthorityMode; readonly resource: CapabilityResource }> =>
  new Map(
    [...access.app, ...(access.kind === "delegating" ? access.delegated : [])].map(([name, entry]) => [
      name,
      { mode: entry.mode, resource: entry.capability.resource },
    ]),
  );

describe("INV-2 sibling: run-start admission resolves every mode through the owner", () => {
  it("admission's access holds every brokered requirement under the owner's mode, delegating exactly when the owner answers delegated for one", async () => {
    await fc.assert(
      fc.property(catalogOmittingArb, ({ raw }) => {
        const catalog = parsed(raw);
        const names = [...Object.keys(raw), "http", "mycorp:widget"];
        const access = admittedAccess(raw, names);
        const entries = entriesOf(access);
        expect([...entries.keys()].sort()).toEqual(Object.keys(raw).sort());
        for (const [name, entry] of Object.entries(raw)) {
          const scope = catalog.get(name)!;
          expect([name, entries.get(name)]).toEqual([name, { mode: authorityOf(scope), resource: resourceOf(scope) }]);
          expect([name, entries.get(name)?.mode]).toEqual([name, entry.authority]);
        }
        expect(access.kind).toBe(Object.values(raw).some((e) => e.authority === "delegated") ? "delegating" : "app");
        expect([...access.passThrough].sort()).toEqual(["http", "mycorp:widget"]);
      }),
    );
  });

  it("a requirement in a built-in namespace the catalog omits is refused capability-unknown at admission, never admitted or passed through", async () => {
    await fc.assert(
      fc.property(catalogOmittingArb, operationArb, ({ raw, omitted }, op) => {
        const missing = `${omitted}:${op}`;
        const requirements = requirementsOf([...Object.keys(raw), missing, "http"]);
        const step = planRunAuthority({
          dagId: DAG,
          identity: USER,
          agent: { kind: "mapped", agentClientId: AGENT },
          requirements,
          brokering: brokeringOf(ISSUER, LEGS, parsed(raw)),
          header: { kind: "absent" },
        });
        expect(step).toEqual({ ok: false, error: { kind: "capability-unknown", capabilities: [requirements[Object.keys(raw).length]!] } });
      }),
    );
  });

  it("accessOf over the owner's classification keys each scope under the owner's mode", async () => {
    await fc.assert(
      fc.property(catalogArb, (raw) => {
        const catalog = parsed(raw);
        const classified = classifyCapabilities(catalog, requirementsOf(Object.keys(raw)));
        if (!classified.ok) throw new Error("a catalog's own keys must classify brokered");
        const entries = entriesOf(accessOf(classified.value));
        for (const [name, entry] of Object.entries(raw)) {
          expect([name, entries.get(name)?.mode]).toEqual([name, authorityOf(catalog.get(name)!)]);
          expect([name, entries.get(name)?.mode]).toEqual([name, entry.authority]);
        }
      }),
    );
  });

  it("routeRequirement routes each admitted capability by the mode the owner answered at admission, and refuses a brokered name outside the access", async () => {
    await fc.assert(
      fc.property(catalogOmittingArb, operationArb, ({ raw, omitted }, op) => {
        const catalog = parsed(raw);
        const access = admittedAccess(raw, Object.keys(raw));
        const namespaces = brokeredNamespacesOf(catalog);
        for (const [name, entry] of Object.entries(raw)) {
          const route = routeRequirement(access, namespaces, name);
          expect([name, route.kind]).toEqual([name, authorityOf(catalog.get(name)!)]);
          expect([name, route.kind]).toEqual([name, entry.authority]);
        }
        expect(routeRequirement(access, namespaces, `${omitted}:${op}`)).toEqual({ kind: "refused-not-admitted", capability: `${omitted}:${op}` });
        expect(routeRequirement(access, namespaces, "http")).toEqual({ kind: "pass-through" });
      }),
    );
  });
});

describe("INV-2 sibling: the drift check reads every current mode through the owner (AD-12)", () => {
  type Flipped = "authority" | "resource" | "permissions";

  /** A generated catalog and a second one with the chosen entries' mode, resource or (delegated only) permissions flipped. */
  const driftArb = catalogArb.chain((raw) =>
    fc.record({
      raw: fc.constant(raw),
      flipped: fc.subarray(Object.keys(raw)),
      field: fc.constantFrom<Flipped>("authority", "resource", "permissions"),
    }),
  );

  /** The permissions a flipped delegated entry is cataloged with instead of entryOf's. */
  const FLIPPED_PERMISSIONS = ["Mail.Send", "User.Read"] as const;

  const flipEntry = (entry: RawEntry, field: Flipped): RawEntry =>
    match(field)
      .with("authority", () => entryOf(entry.authority === "app" ? "delegated" : "app", entry.resource))
      .with("resource", () => ({ ...entry, resource: entry.resource === "graph" ? ("dynamics" as const) : ("graph" as const) }))
      .with("permissions", () => (entry.authority === "delegated" ? { ...entry, permissions: FLIPPED_PERMISSIONS } : entry))
      .exhaustive();

  const flip = (raw: RawCatalog, names: readonly string[], field: Flipped): RawCatalog =>
    Object.fromEntries(Object.entries(raw).map(([name, entry]) => [name, names.includes(name) ? flipEntry(entry, field) : entry]));

  /** A scope's permissions, or none for an app scope. */
  const permissionsOf = (scope: CapabilityScope): DelegatedPermissions | undefined => {
    const grant = grantOf(scope);
    return grant.mode === "delegated" ? grant.permissions : undefined;
  };

  it("admitted under one catalog, a second flipping modes reports mode-changed for exactly the entries whose owner answer changed; resource-changed (IN-22) and permissions-changed (ADR-0106) likewise", async () => {
    await fc.assert(
      fc.property(driftArb, ({ raw, flipped, field }) => {
        const names = [...Object.keys(raw), "http"];
        const access = admittedAccess(raw, names);
        const before = parsed(raw);
        const after = parsed(flip(raw, flipped, field));
        const result = checkAdmittedAuthority(access, brokeringOf(ISSUER, LEGS, after), requirementsOf(names));
        const changedModes = Object.keys(raw).filter((name) => authorityOf(after.get(name)!) !== authorityOf(before.get(name)!)).sort();
        const changedResources = Object.keys(raw).filter((name) => resourceOf(after.get(name)!) !== resourceOf(before.get(name)!)).sort();
        // A permissions change is one of a capability delegated both then and now.
        const changedPermissions = Object.keys(raw)
          .filter((name) => {
            const [then, now] = [permissionsOf(before.get(name)!), permissionsOf(after.get(name)!)];
            return then !== undefined && now !== undefined && then.join(" ") !== now.join(" ");
          })
          .sort();
        const delegatedFlipped = flipped.filter((name) => raw[name]?.authority === "delegated");
        expect(
          match(field)
            .with("authority", () => changedModes)
            .with("resource", () => changedResources)
            .with("permissions", () => changedPermissions)
            .exhaustive(),
        ).toEqual([...(field === "permissions" ? delegatedFlipped : flipped)].sort());
        const expected: readonly AuthorityChange[] = [
          ...changedModes.map((capability): AuthorityChange => ({ capability, change: "mode-changed" })),
          ...changedResources.map((capability): AuthorityChange => ({
            capability,
            change: "resource-changed",
            from: resourceOf(before.get(capability)!),
            to: resourceOf(after.get(capability)!),
          })),
          ...changedPermissions.map((capability): AuthorityChange => ({
            capability,
            change: "permissions-changed",
            from: permissionsOf(before.get(capability)!)!,
            to: permissionsOf(after.get(capability)!)!,
          })),
        ];
        const [first, ...rest] = expected;
        expect(result).toEqual(first === undefined ? ok(undefined) : err({ kind: "authority-changed" as const, changes: [first, ...rest] }));
      }),
    );
  });
});

// ── Sibling rows: capability-authority.ts (the mint path over an admitted run) ──

/** The catalog keys a narrowed handle serves, at the resource that handle calls. */
const HANDLE_KEYS = ["msgraph:mail.send", "msgraph:sites.read", "dynamics:read"] as const;
const HANDLE_RESOURCE: Readonly<Record<(typeof HANDLE_KEYS)[number], CapabilityResource>> = {
  "msgraph:mail.send": "graph",
  "msgraph:sites.read": "graph",
  "dynamics:read": "dynamics",
};

/** A generated catalog plus a generated subset of the handle keys, each under a generated mode. */
const mintCatalogArb: fc.Arbitrary<RawCatalog> = fc
  .tuple(catalogArb, fc.subarray([...HANDLE_KEYS]), fc.tuple(modeArb, modeArb, modeArb))
  .map(([raw, keys, modes]) => ({
    ...raw,
    ...Object.fromEntries(keys.map((key) => [key, entryOf(modes[HANDLE_KEYS.indexOf(key)]!, HANDLE_RESOURCE[key], DELEGABLE_PERMISSIONS[key].standard)])),
  }));

const ENTRA_IDENTITY = { model: "app-registration", tenant: TENANT, identity: "a1a1a1a1-0000-4000-8000-000000000002" as EntraClientId } as EntraIdentityRef;

const credential = (): AcquiredCredential => (({
  accessToken: redactSecret("credential"),
  expiresInSec: 3600 as ExpiresInSec
}) as AcquiredCredential);

/** The user run the real admission admitted for `names`: user-delegated exactly when its access is delegating. */
const admittedRun = (raw: RawCatalog, names: readonly string[]): BoundAuthority<BrokeredRunAuthority> => {
  const access = admittedAccess(raw, names);
  const initiator = { realmSub: USER.sub, entra: USER.entra };
  if (access.kind === "app") return boundAs<BrokeredRunAuthority>(runId("r"), { kind: "user-app", agentClientId: AGENT, initiator, access });
  const cap = parseCustodySeconds(60, 60);
  if (!cap.ok) throw new Error(`fixture custody cap refused: ${JSON.stringify(cap.error)}`);
  const delegation = openDelegationWindow(epochMsOf(0), durationOfMs(60_000), cap.value);
  return boundAs<BrokeredRunAuthority>(runId("r"), { kind: "user-delegated", agentClientId: AGENT, initiator, access, delegation });
};

describe("INV-2 sibling: the mint path acquires under the mode the owner answered at admission", () => {
  it("every admitted capability is acquired on the owner's mode's path and audited under the owner's mode, over a run the real admission admitted", async () => {
    await fc.assert(
      fc.property(mintCatalogArb, async (raw) => {
        const catalog = parsed(raw);
        const names = Object.keys(raw);
        const paths = new Map<string, AuthorityMode>();
        const audit = createCapturingAuditSink();
        const silent: LogPort = { info: () => undefined, warn: () => undefined, error: () => undefined };
        const authority = createCapabilityAuthority({
          identityOf: () => ok(ENTRA_IDENTITY),
          brokered: brokeredNamespacesOf(catalog),
          assignedScopes: () => new Set(names),
          dynamicsOrgHost: orgHostOf("acme.crm4.dynamics.com"),
          mint: { mintFederationAssertion: async (_a, capability) => ok({ token: redactSecret("assertion"), capability } as FederatedAssertion) },
          entra: {
            acquireApp: async (_i, assertion) => (paths.set(assertion.capability.name, "app"), ok(credential())),
            establishDelegation: () => Promise.reject(new Error("never on the mint path")),
            redeemDelegation: () => Promise.reject(new Error("only the custody cell redeems")),
          },
          custodyCellOf: () => ({ redeem: async ({ gated }) => (paths.set(gated.capability.name, "delegated"), ok(credential())) }),
          graph: { request: async () => ({ status: 200, json: {} }) },
          tracer: { withSpan: (_n, _t, fn) => fn() },
          logger: silent,
          audit: audit.sink as AuditPort,
          now: () => epochMsOf(0),
        });
        const minting = authority.forRun(admittedRun(raw, names));
        for (const name of names) {
          const before = audit.records.length;
          const minted = await minting.broker.mintFor({ origin: minting.origin, runId: runId("r"), dagId: DAG, nodeId: nodeId("n") }, [name as Capability]);
          const owner = authorityOf(catalog.get(name)!);
          const served = (HANDLE_KEYS as readonly string[]).includes(name) && HANDLE_RESOURCE[name as (typeof HANDLE_KEYS)[number]] === raw[name]!.resource;
          // Exact per name: the mint answers Ok exactly when the handle serves the name, and adds exactly one
          // audit record, this name's, under the owner's mode (a mint, or a capability-without-handle refusal).
          expect([name, minted.ok]).toEqual([name, served]);
          expect(
            audit.records.slice(before).map(({ method, args: [, payload] }) => [method, payload?.scope, payload?.authority, payload?.result]),
          ).toEqual([[served ? "info" : "warn", name, owner, served ? "mint" : "refusal"]]);
          expect([name, paths.get(name)]).toEqual([name, served ? owner : undefined]);
        }
      }),
    );
  });
});

// ── Sibling rows: http/handlers/manifest.ts (the published per-capability modes) ──

describe("INV-2 sibling: the manifest publishes the owner's mode for every scope", () => {
  /** The block the manifest publishes for `names` under `raw`, over the boot BrokeringNow admission reads. */
  const publishedFor = (raw: RawCatalog, names: readonly string[]) =>
    manifestAuthorityOf({ brokering: brokeringOf(ISSUER, LEGS, parsed(raw)), agentClientMap: { [DAG]: AGENT } }, DAG, requirementsOf(names));

  it("every brokered requirement is published under the owner's mode, in inventory order, not-brokered names left out", async () => {
    await fc.assert(
      fc.property(catalogOmittingArb, ({ raw }) => {
        const catalog = parsed(raw);
        const block = publishedFor(raw, [...Object.keys(raw), "http", "mycorp:widget"]);
        if (block.kind !== "brokered") throw new Error(`expected a brokered block: ${JSON.stringify(block)}`);
        expect(block.capabilities).toEqual(
          Object.keys(raw).map((name, i) => ({ nodeId: nodeId(`n${i}`), capability: name, ...grantOf(catalog.get(name)!) })),
        );
        expect(block.capabilities.map(({ mode }) => mode)).toEqual(Object.values(raw).map((entry) => entry.authority));
      }),
    );
  });

  it("the delegated header is required exactly when the owner answers delegated for one requirement, as admission decides", async () => {
    await fc.assert(
      fc.property(catalogOmittingArb, ({ raw }) => {
        const names = [...Object.keys(raw), "http"];
        const block = publishedFor(raw, names);
        if (block.kind !== "brokered") throw new Error(`expected a brokered block: ${JSON.stringify(block)}`);
        const delegating = Object.values(raw).some((entry) => entry.authority === "delegated");
        expect(block.delegatedHeader.kind).toBe(delegating ? "required" : "refused");
        expect(admittedAccess(raw, names).kind).toBe(delegating ? "delegating" : "app");
      }),
    );
  });

  it("the published modes are exactly the modes the real admission admits", async () => {
    await fc.assert(
      fc.property(catalogArb, (raw) => {
        const names = Object.keys(raw);
        const block = publishedFor(raw, names);
        if (block.kind !== "brokered") throw new Error(`expected a brokered block: ${JSON.stringify(block)}`);
        const admitted = entriesOf(admittedAccess(raw, names));
        expect(new Map(block.capabilities.map(({ capability, mode }) => [capability, mode]))).toEqual(
          new Map([...admitted].map(([name, entry]) => [name, entry.mode])),
        );
      }),
    );
  });

  it("a requirement in a built-in namespace the catalog omits is published capability-unknown, never a mode or a pass-through", async () => {
    await fc.assert(
      fc.property(catalogOmittingArb, operationArb, ({ raw, omitted }, op) => {
        const missing = `${omitted}:${op}`;
        const names = [...Object.keys(raw), missing, "http"];
        expect(publishedFor(raw, names)).toEqual({
          kind: "capability-unknown",
          requirements: [{ nodeId: nodeId(`n${Object.keys(raw).length}`), capability: missing }],
        });
      }),
    );
  });

  it("an unbrokered host publishes no mode for any requirement", async () => {
    await fc.assert(
      fc.property(catalogArb, (raw) => {
        const block = manifestAuthorityOf({ brokering: brokeringOf(undefined, LEGS, parsed(raw)), agentClientMap: { [DAG]: AGENT } }, DAG, requirementsOf(Object.keys(raw)));
        expect(block).toEqual({ kind: "unbrokered", delegatedHeader: { kind: "refused" } });
      }),
    );
  });
});
