/**
 * HostError's identity-redesign variants and every exhaustive table they
 * extend (host-error.ts):
 *
 * - `identity-config-invalid{faults}` (AS-013, AS-033, FR-019): the boot
 *   refusal of a configured Entra leg that is incomplete or inconsistent, or of
 *   a removed key. 500, a server fault; its line names every offender.
 *
 * - `capability-catalog-invalid{faults}` (AS-009, FR-005 boot face): the boot
 *   refusal of a catalog arriving as data. 500, a server fault; its rendered
 *   line names every offending capability and its fault, never a value.
 * - `run-authority-refused{refusal}` (CT-1): one HTTP status per
 *   RunAuthorityRefusal kind, and per reason for `delegation-not-established`;
 *   disclosed client-safe at every status, since a refusal names only checks,
 *   keys, nodes and capabilities; the 401s name the delegated header and
 *   audience.
 * - Both are recognised at the throwing seam (`parseHostError`) as fresh,
 *   deeply frozen snapshots, and a malformed one is refused.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { dagId, nodeId, runId } from "@fuguejs/framework";
import { CAPABILITY_CATALOG, loadCapabilityCatalog, type CatalogFault } from "../capability-catalog.js";
import {
  discloseHostError,
  formatHostError,
  GENERIC_SERVER_FAULT_MESSAGE,
  HOST_ERROR_KINDS,
  httpStatusFor,
  parseHostError,
  retryAfterSecondsFor,
  SERVER_STATUS_DISCLOSURE,
  type HostError,
} from "../host-error.js";
import { tenantId } from "../tenant-id.js";
import type {
  DelegatedTokenInvalidReason,
  DelegationNotEstablishedReason,
  DelegationUnavailableKey,
  IdentityConfigFault,
  RequirementRef,
  RunAuthorityRefusal,
} from "../run-authority-contract.js";
import type { NonEmptyArray } from "../primitives.js";
import { agentClientIdOf, entraClient, unwrap } from "./fixtures.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const HEADER = "X-Fugue-Delegated-Authorization";
const AUDIENCE = entraClient("b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6");

const TOKEN_INVALID_REASONS = [
  "malformed",
  "signature",
  "issuer",
  "tenant",
  "audience",
  "client",
  "expired",
  "not-yet-valid",
  "not-delegated",
  "scope",
  "version",
] as const satisfies readonly DelegatedTokenInvalidReason[];

/** Every refusal kind, keyed by the contract union: a new kind fails to compile here until a case pins its status. */
const REFUSAL_KINDS = {
  "capability-unknown": true,
  "delegated-capability-requires-user": true,
  "delegated-token-required": true,
  "delegated-token-invalid": true,
  "identity-binding-mismatch": true,
  "reauthorization-initiator-mismatch": true,
  "reauthorization-window-closed": true,
  "reauthorization-agent-unmapped": true,
  "reauthorization-token-required": true,
  "delegated-token-unexpected": true,
  "delegation-unconfigured": true,
  "agent-client-unmapped": true,
  "delegation-not-established": true,
} as const satisfies Record<RunAuthorityRefusal["kind"], true>;

/** Every establishment reason, keyed by the contract union. */
const NOT_ESTABLISHED = {
  refused: true,
  "federation-rejected": true,
  "grant-missing": true,
  unreachable: true,
  unconfigured: true,
  defect: true,
  "window-closed": true,
} as const satisfies Record<DelegationNotEstablishedReason, true>;
const NOT_ESTABLISHED_REASONS = Object.keys(NOT_ESTABLISHED) as readonly DelegationNotEstablishedReason[];

const UNAVAILABLE_KEYS = [
  "ENTRA_TENANT_ID",
  "ENTRA_AGENT_IDENTITIES",
  "DELEGATED_CUSTODY_KEYS",
  "DELEGATED_CLIENT_APPS",
  "DELEGATED_SCOPE",
] as const satisfies readonly DelegationUnavailableKey[];

const ref = (node: string, capability: string): RequirementRef => ({ nodeId: nodeId(node), capability });

type Case = readonly [RunAuthorityRefusal, number];

/**
 * One refusal of every kind, every token-invalid reason and every
 * not-established reason, each with the status CT-1's table gives it.
 */
const CASES: readonly Case[] = [
  [{ kind: "capability-unknown", capabilities: [ref("read", "msgraph:files.write"), ref("crm", "dynamics:write")] }, 503],
  [{ kind: "delegated-capability-requires-user", nodeId: nodeId("read"), capability: "msgraph:calendar.read" }, 403],
  [{ kind: "delegated-token-required", requirements: [ref("read", "msgraph:calendar.read")], audience: AUDIENCE }, 401],
  ...TOKEN_INVALID_REASONS.map((reason): Case => [{ kind: "delegated-token-invalid", reason }, 401]),
  [{ kind: "identity-binding-mismatch", field: "oid" }, 403],
  [{ kind: "identity-binding-mismatch", field: "tid" }, 403],
  [{ kind: "reauthorization-initiator-mismatch", field: "identity" }, 403],
  [{ kind: "reauthorization-initiator-mismatch", field: "oid" }, 403],
  [{ kind: "reauthorization-initiator-mismatch", field: "tid" }, 403],
  [{ kind: "reauthorization-window-closed" }, 410],
  [{ kind: "reauthorization-agent-unmapped" }, 503],
  [{ kind: "reauthorization-token-required", audience: AUDIENCE }, 401],
  [{ kind: "delegated-token-unexpected" }, 400],
  [{ kind: "delegation-unconfigured", missing: ["DELEGATED_CLIENT_APPS", "DELEGATED_SCOPE"] }, 503],
  [{ kind: "agent-client-unmapped", dagId: dagId("mail-dag") }, 503],
  [{ kind: "delegation-not-established", reason: "refused" }, 403],
  [{ kind: "delegation-not-established", reason: "federation-rejected" }, 502],
  [{ kind: "delegation-not-established", reason: "grant-missing" }, 403],
  [{ kind: "delegation-not-established", reason: "unreachable" }, 503],
  [{ kind: "delegation-not-established", reason: "unconfigured" }, 503],
  [{ kind: "delegation-not-established", reason: "defect" }, 500],
  [{ kind: "delegation-not-established", reason: "window-closed" }, 503],
];

const REFUSALS: readonly RunAuthorityRefusal[] = CASES.map(([refusal]) => refusal);

/** The status a case pins for a refusal of this kind (and, for an establishment refusal, this reason). */
const statusOf = (refusal: RunAuthorityRefusal): number => {
  const pinned = CASES.find(([candidate]) =>
    candidate.kind === refusal.kind &&
    (candidate.kind !== "delegation-not-established" ||
      (refusal.kind === "delegation-not-established" && candidate.reason === refusal.reason)));
  if (pinned === undefined) throw new Error(`fixture: no status pinned for ${refusal.kind}`);
  return pinned[1];
};

const refused = (refusal: RunAuthorityRefusal): HostError => ({ kind: "run-authority-refused", refusal });

/** A boot refusal built the way the host builds one: a data catalog through loadCapabilityCatalog. */
const catalogInvalid = (raw: unknown): HostError => {
  const loaded = loadCapabilityCatalog(raw);
  if (loaded.ok) throw new Error("fixture: expected the catalog to be refused");
  return loaded.error;
};

/** The refusal of CAPABILITY_AUTHORITY overrides over the code catalog (ADR-0108). */
const overridesInvalid = (overrides: Readonly<Record<string, unknown>>): HostError => {
  const loaded = loadCapabilityCatalog(CAPABILITY_CATALOG, overrides);
  if (loaded.ok) throw new Error("fixture: expected the overrides to be refused");
  return loaded.error;
};

/** Every object in `copy`, at every depth, is frozen and is not the object at the same path in `original`. */
const expectFrozenCopy = (copy: unknown, original: unknown, path = "parsed"): void => {
  if (typeof copy !== "object" || copy === null) return;
  expect([path, Object.isFrozen(copy)]).toEqual([path, true]);
  expect([path, copy === original]).toEqual([path, false]);
  for (const [key, value] of Object.entries(copy)) {
    expectFrozenCopy(value, typeof original === "object" && original !== null ? Reflect.get(original, key) : undefined, `${path}.${key}`);
  }
};

/**
 * `source` is recognised at the throwing seam (parseHostError) as a fresh,
 * deeply frozen snapshot: equal to it, sharing no object with it, frozen at
 * every depth.
 */
const expectFreshFrozenSnapshot = (source: HostError): void => {
  const parsed = parseHostError(source);
  expect(parsed).toEqual(source);
  expectFrozenCopy(parsed, source);
};

const FAULTY_CATALOG = {
  "msgraph:files.read": { resource: "graph" },
  "msgraph:files.write": { authority: "owner-SENTINEL", resource: "graph" },
  "crm:accounts.read": { authority: "app" },
  "dynamics:write": { authority: "app", resource: "sharepoint-SENTINEL" },
  "Bad Key": { authority: "app", resource: "graph" },
  "msgraph:sites.read": { authority: "app", resource: "graph" },
};

// ── Arbitraries ──────────────────────────────────────────────────────────────

const idArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/);
const nonEmpty = <T>(item: fc.Arbitrary<T>): fc.Arbitrary<NonEmptyArray<T>> =>
  fc.tuple(item, fc.array(item, { maxLength: 3 })).map(([first, rest]): NonEmptyArray<T> => [first, ...rest]);
const refArb = fc.tuple(idArb, fc.stringMatching(/^[a-z]{1,8}:[a-z.]{1,10}$/)).map(([n, c]) => ref(n, c));
const audienceArb = fc.uuid().map(entraClient);

const refusalArb: fc.Arbitrary<RunAuthorityRefusal> = fc.oneof(
  nonEmpty(refArb).map((capabilities): RunAuthorityRefusal => ({ kind: "capability-unknown", capabilities })),
  refArb.map((r): RunAuthorityRefusal => ({
    kind: "delegated-capability-requires-user",
    nodeId: r.nodeId,
    capability: r.capability,
  })),
  fc.tuple(nonEmpty(refArb), audienceArb).map(([requirements, audience]): RunAuthorityRefusal => ({
    kind: "delegated-token-required",
    requirements,
    audience,
  })),
  fc.constantFrom(...TOKEN_INVALID_REASONS).map((reason): RunAuthorityRefusal => ({ kind: "delegated-token-invalid", reason })),
  fc.constantFrom("oid" as const, "tid" as const).map((field): RunAuthorityRefusal => ({ kind: "identity-binding-mismatch", field })),
  fc.constantFrom("identity" as const, "oid" as const, "tid" as const).map((field): RunAuthorityRefusal => ({
    kind: "reauthorization-initiator-mismatch",
    field,
  })),
  fc.constant<RunAuthorityRefusal>({ kind: "reauthorization-window-closed" }),
  fc.constant<RunAuthorityRefusal>({ kind: "reauthorization-agent-unmapped" }),
  audienceArb.map((audience): RunAuthorityRefusal => ({ kind: "reauthorization-token-required", audience })),
  fc.constant<RunAuthorityRefusal>({ kind: "delegated-token-unexpected" }),
  nonEmpty(fc.constantFrom(...UNAVAILABLE_KEYS)).map((missing): RunAuthorityRefusal => ({
    kind: "delegation-unconfigured",
    missing,
  })),
  idArb.map((id): RunAuthorityRefusal => ({ kind: "agent-client-unmapped", dagId: dagId(id) })),
  fc.constantFrom(...NOT_ESTABLISHED_REASONS).map((reason): RunAuthorityRefusal => ({
    kind: "delegation-not-established",
    reason,
  })),
);

// ── The kind table ───────────────────────────────────────────────────────────

describe("HOST_ERROR_KINDS", () => {
  test("holds both identity-redesign kinds", () => {
    expect(HOST_ERROR_KINDS).toMatchObject({ "capability-catalog-invalid": true, "run-authority-refused": true });
  });
});

// ── The 5xx disclosure policy ────────────────────────────────────────────────

describe("SERVER_STATUS_DISCLOSURE", () => {
  test("declares every kind's 5xx treatment explicitly: only run-authority-refused keeps its curated line", () => {
    expect(new Set(Object.keys(SERVER_STATUS_DISCLOSURE))).toEqual(new Set(Object.keys(HOST_ERROR_KINDS)));
    expect(
      Object.entries(SERVER_STATUS_DISCLOSURE).filter(([, treatment]) => treatment === "curated").map(([kind]) => kind),
    ).toEqual(["run-authority-refused"]);
    expect(Object.isFrozen(SERVER_STATUS_DISCLOSURE)).toBe(true);
  });

  test("discloseHostError follows the kind's row at a 5xx status: redacted kinds hide their line, curated ones show it", () => {
    const acme = unwrap(tenantId("acme"));
    const cases: ReadonlyArray<readonly [HostError, "server-fault" | "client-safe"]> = [
      [catalogInvalid(FAULTY_CATALOG), "server-fault"],
      [{ kind: "worker-unavailable", tenant: acme }, "server-fault"],
      [{ kind: "internal-invariant-violated", message: "forged id SENTINEL", context: {} }, "server-fault"],
      [refused({ kind: "capability-unknown", capabilities: [ref("read", "msgraph:files.write")] }), "client-safe"],
      [refused({ kind: "delegation-not-established", reason: "defect" }), "client-safe"],
    ];
    for (const [error, disclosure] of cases) {
      expect(httpStatusFor(error)).toBeGreaterThanOrEqual(500);
      expect([error.kind, discloseHostError(error).kind]).toEqual([error.kind, disclosure]);
      expect(disclosure === "client-safe").toBe(SERVER_STATUS_DISCLOSURE[error.kind] === "curated");
    }
    expect(JSON.stringify(discloseHostError(cases[2]![0]).message)).not.toContain("SENTINEL");
  });
});

// ── capability-catalog-invalid ───────────────────────────────────────────────

describe("capability-catalog-invalid (AS-009 boot refusal)", () => {
  test("AS-009: is a 500 host fault with no Retry-After", () => {
    const error = catalogInvalid(FAULTY_CATALOG);
    expect(httpStatusFor(error)).toBe(500);
    expect(retryAfterSecondsFor(error)).toBeUndefined();
  });

  test("AS-009: its line names every offending capability with its fault, and never a value", () => {
    const line = formatHostError(catalogInvalid(FAULTY_CATALOG));
    expect(line).toStartWith("capability catalog invalid: ");
    for (const capability of ["msgraph:files.read", "msgraph:files.write", "crm:accounts.read", "dynamics:write", "Bad Key"]) {
      expect(line).toContain(`'${capability}'`);
    }
    expect(line).not.toContain("msgraph:sites.read");
    expect(line).not.toContain("SENTINEL");
  });

  test("each fault kind has its own actionable wording", () => {
    const lines = new Map<CatalogFault["kind"], string>([
      ["catalog-not-a-record", formatHostError(catalogInvalid(null))],
      ["scope-malformed", formatHostError(catalogInvalid({ "Bad Key": { authority: "app", resource: "graph" } }))],
      ["authority-missing", formatHostError(catalogInvalid({ "msgraph:a": { resource: "graph" } }))],
      ["authority-unknown", formatHostError(catalogInvalid({ "msgraph:a": { authority: "user", resource: "graph" } }))],
      ["resource-missing", formatHostError(catalogInvalid({ "msgraph:a": { authority: "app" } }))],
      ["resource-unknown", formatHostError(catalogInvalid({ "msgraph:a": { authority: "app", resource: "files" } }))],
      ["permissions-missing", formatHostError(catalogInvalid({ "msgraph:a": { authority: "delegated", resource: "graph" } }))],
      ["permissions-malformed", formatHostError(catalogInvalid({ "msgraph:a": { authority: "delegated", resource: "graph", permissions: [".default"] } }))],
      ["permissions-not-delegated", formatHostError(catalogInvalid({ "msgraph:a": { authority: "app", resource: "graph", permissions: ["Mail.Send"] } }))],
      ["permissions-beyond-capability", formatHostError(overridesInvalid({ "msgraph:mail.send": { authority: "delegated", permissions: ["Mail.ReadWrite"] } }))],
      ["override-uncatalogued", formatHostError(overridesInvalid({ "msgraph:a": { authority: "app" } }))],
      ["override-field-forbidden", formatHostError(overridesInvalid({ "msgraph:mail.send": { authority: "app", resource: "dynamics" } }))],
    ]);
    expect(new Set(lines.keys()).size).toBe(12);
    expect(new Set(lines.values()).size).toBe(lines.size);
    expect(lines.get("catalog-not-a-record")).toContain("not a record");
    expect(lines.get("scope-malformed")).toContain("<namespace>:<operation>");
    expect(lines.get("authority-missing")).toContain("no authority mode");
    expect(lines.get("authority-unknown")).toContain("app or delegated");
    expect(lines.get("resource-missing")).toContain("no resource");
    expect(lines.get("resource-unknown")).toContain("graph or dynamics");
    expect(lines.get("permissions-missing")).toContain("names no permissions");
    expect(lines.get("permissions-malformed")).toContain("'msgraph:a'");
    expect(lines.get("permissions-not-delegated")).toContain("app capability");
    expect(lines.get("permissions-beyond-capability")).toContain("'msgraph:mail.send' is delegated with a permission its handle cannot use (it may be delegated with: Mail.Send, Mail.Send.Shared)");
    // The refused permission itself is never echoed back.
    expect(lines.get("permissions-beyond-capability")).not.toContain("Mail.ReadWrite");
    expect(lines.get("override-uncatalogued")).toContain("CAPABILITY_AUTHORITY names 'msgraph:a'");
    expect(lines.get("override-field-forbidden")).toContain("CAPABILITY_AUTHORITY sets a field other than authority and permissions");
    // A malformed permission is never echoed back: the line names the capability, not the value.
    expect(lines.get("permissions-malformed")).not.toContain(".default'");
  });

  test("is disclosed as a server fault: the generic message to the caller, the named faults to the log", () => {
    const error = catalogInvalid(FAULTY_CATALOG);
    expect(discloseHostError(error)).toEqual({
      kind: "server-fault",
      status: 500,
      message: GENERIC_SERVER_FAULT_MESSAGE,
      detail: formatHostError(error),
    });
  });

  test("is recognised at the throwing seam as a fresh, deeply frozen snapshot", () => {
    expectFreshFrozenSnapshot(catalogInvalid(FAULTY_CATALOG));
    expectFreshFrozenSnapshot(overridesInvalid({ "msgraph:a": { authority: "app" }, "msgraph:mail.send": { authority: "app", resource: "graph" } }));
    expect(parseHostError(catalogInvalid([]))).toEqual({
      kind: "capability-catalog-invalid",
      faults: [{ kind: "catalog-not-a-record" }],
    });
  });

  test.each([
    ["no faults", { kind: "capability-catalog-invalid", faults: [] }],
    ["faults not an array", { kind: "capability-catalog-invalid", faults: { kind: "catalog-not-a-record" } }],
    ["missing faults", { kind: "capability-catalog-invalid" }],
    ["an extra field", { kind: "capability-catalog-invalid", faults: [{ kind: "catalog-not-a-record" }], extra: 1 }],
    ["an unknown fault kind", { kind: "capability-catalog-invalid", faults: [{ kind: "authority-default", capability: "msgraph:a" }] }],
    ["an entry fault without its capability", { kind: "capability-catalog-invalid", faults: [{ kind: "authority-missing" }] }],
    ["a non-string capability", { kind: "capability-catalog-invalid", faults: [{ kind: "authority-missing", capability: 1 }] }],
    ["a fault carrying a value", {
      kind: "capability-catalog-invalid",
      faults: [{ kind: "authority-unknown", capability: "msgraph:a", value: "user" }],
    }],
    ["not-a-record naming a capability", {
      kind: "capability-catalog-invalid",
      faults: [{ kind: "catalog-not-a-record", capability: "msgraph:a" }],
    }],
  ])("refuses a malformed capability-catalog-invalid: %s", (_case, candidate) => {
    expect(parseHostError(candidate)).toBeUndefined();
  });
});

// ── identity-config-invalid ──────────────────────────────────────────────────

/** One of every identity configuration fault, as planAuthorityLegs returns them. */
const EVERY_IDENTITY_FAULT: NonEmptyArray<IdentityConfigFault> = [
  { kind: "removed-key", key: "ENTRA_CLIENT_ID", replacement: "ENTRA_IDENTITY_MODEL and ENTRA_AGENT_IDENTITIES" },
  { kind: "identity-model-missing" },
  { kind: "identity-model-unknown", value: "per-tenant" },
  { kind: "blueprint-missing", agentClientIds: ["fugue-agent-bp-a", "fugue-agent-bp-b"].map(agentClientIdOf) },
  { kind: "blueprint-forbidden", model: "app-registration" },
  { kind: "blueprint-orphan", agentClientIds: ["fugue-agent-bp-gone"] },
  {
    kind: "blueprint-shared",
    entraClientId: "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6",
    agentClientIds: ["fugue-agent-bp-x", "fugue-agent-bp-y"].map(agentClientIdOf),
  },
  { kind: "agent-identity-missing", agentClientIds: ["fugue-agent-mail", "fugue-agent-ops"].map(agentClientIdOf) },
  { kind: "agent-identity-orphan", agentClientIds: ["fugue-agent-gone"] },
  {
    kind: "agent-identity-shared",
    entraClientId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    agentClientIds: ["fugue-agent-x", "fugue-agent-y"].map(agentClientIdOf),
  },
  { kind: "custody-max-exceeds-run-ttl", maxSec: 86_401, runTtlSec: 86_400 },
  {
    kind: "delegation-required-by-override",
    capabilities: ["msgraph:sites.read", "dynamics:read"],
    missing: ["DELEGATED_CUSTODY_KEYS", "DELEGATED_SCOPE"],
  },
];

const identityInvalid = (faults: NonEmptyArray<IdentityConfigFault>): HostError => ({ kind: "identity-config-invalid", faults });

describe("identity-config-invalid (AS-013, AS-033 boot refusal)", () => {
  test("is a kind of its own, a 500 host fault with no Retry-After", () => {
    expect(HOST_ERROR_KINDS).toMatchObject({ "identity-config-invalid": true });
    const error = identityInvalid(EVERY_IDENTITY_FAULT);
    expect(httpStatusFor(error)).toBe(500);
    expect(retryAfterSecondsFor(error)).toBeUndefined();
  });

  test("AS-013: its line names every offending agent client", () => {
    const line = formatHostError(identityInvalid(EVERY_IDENTITY_FAULT));
    expect(line).toStartWith("identity configuration invalid: ");
    for (const offender of [
      "fugue-agent-mail",
      "fugue-agent-ops",
      "fugue-agent-gone",
      "fugue-agent-x",
      "fugue-agent-y",
      "fugue-agent-bp-a",
      "fugue-agent-bp-b",
      "fugue-agent-bp-gone",
      "fugue-agent-bp-x",
      "fugue-agent-bp-y",
    ]) {
      expect(line).toContain(`'${offender}'`);
    }
    expect(line).toContain("a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d");
    expect(line).toContain("b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6");
  });

  test("AS-033: a missing model names the key and both models, and states there is no default", () => {
    const line = formatHostError(identityInvalid([{ kind: "identity-model-missing" }]));
    expect(line).toContain("ENTRA_IDENTITY_MODEL");
    expect(line).toContain("agent-id");
    expect(line).toContain("app-registration");
    expect(line).toContain("no default");
  });

  test("each fault kind has its own actionable wording, naming the key an operator sets", () => {
    const lineOf = (fault: IdentityConfigFault): string => formatHostError(identityInvalid([fault]));
    const lines = new Map(EVERY_IDENTITY_FAULT.map((fault) => [fault.kind, lineOf(fault)]));
    expect(new Set(lines.values()).size).toBe(lines.size);
    expect(lines.get("removed-key")).toContain("ENTRA_CLIENT_ID");
    expect(lines.get("removed-key")).toContain("ENTRA_IDENTITY_MODEL and ENTRA_AGENT_IDENTITIES");
    expect(lines.get("identity-model-unknown")).toContain("'per-tenant'");
    expect(lines.get("blueprint-missing")).toContain("ENTRA_AGENT_BLUEPRINTS");
    expect(lines.get("blueprint-forbidden")).toContain("ENTRA_AGENT_BLUEPRINTS");
    expect(lines.get("blueprint-orphan")).toContain("ENTRA_AGENT_BLUEPRINTS");
    expect(lines.get("blueprint-orphan")).toContain("AGENT_CLIENT_MAP");
    expect(lines.get("blueprint-shared")).toContain("each needs its own");
    expect(lines.get("agent-identity-missing")).toContain("ENTRA_AGENT_IDENTITIES");
    expect(lines.get("agent-identity-orphan")).toContain("AGENT_CLIENT_MAP");
    expect(lines.get("custody-max-exceeds-run-ttl")).toContain("DELEGATED_CUSTODY_MAX_SEC");
    expect(lines.get("custody-max-exceeds-run-ttl")).toContain("86401");
    expect(lines.get("custody-max-exceeds-run-ttl")).toContain("86400");
    expect(lines.get("delegation-required-by-override")).toContain("CAPABILITY_AUTHORITY marks 'msgraph:sites.read', 'dynamics:read' delegated");
    expect(lines.get("delegation-required-by-override")).toContain("set DELEGATED_CUSTODY_KEYS, DELEGATED_SCOPE, or mark them app");
  });

  test("is disclosed as a server fault: the generic message to the caller, the named faults to the log", () => {
    const error = identityInvalid(EVERY_IDENTITY_FAULT);
    expect(SERVER_STATUS_DISCLOSURE["identity-config-invalid"]).toBe("redacted");
    expect(discloseHostError(error)).toEqual({
      kind: "server-fault",
      status: 500,
      message: GENERIC_SERVER_FAULT_MESSAGE,
      detail: formatHostError(error),
    });
  });

  test("is recognised at the throwing seam as a fresh, deeply frozen snapshot", () => {
    expectFreshFrozenSnapshot(identityInvalid(EVERY_IDENTITY_FAULT));
  });

  test.each([
    ["no faults", { kind: "identity-config-invalid", faults: [] }],
    ["missing faults", { kind: "identity-config-invalid" }],
    ["an extra field", { kind: "identity-config-invalid", faults: [{ kind: "identity-model-missing" }], extra: 1 }],
    ["an unknown fault kind", { kind: "identity-config-invalid", faults: [{ kind: "identity-model-default" }] }],
    ["a fault with an extra field", { kind: "identity-config-invalid", faults: [{ kind: "identity-model-missing", value: "x" }] }],
    ["a missing blueprint naming no agent", { kind: "identity-config-invalid", faults: [{ kind: "blueprint-missing" }] }],
    ["a blueprint orphan naming no agent", { kind: "identity-config-invalid", faults: [{ kind: "blueprint-orphan", agentClientIds: [] }] }],
    ["a shared blueprint without its id", {
      kind: "identity-config-invalid",
      faults: [{ kind: "blueprint-shared", agentClientIds: ["fugue-agent-x", "fugue-agent-y"] }],
    }],
    ["an unknown model with no value", { kind: "identity-config-invalid", faults: [{ kind: "identity-model-unknown" }] }],
    ["a forbidden blueprint under agent-id", {
      kind: "identity-config-invalid",
      faults: [{ kind: "blueprint-forbidden", model: "agent-id" }],
    }],
    ["agent ids that are not strings", {
      kind: "identity-config-invalid",
      faults: [{ kind: "agent-identity-missing", agentClientIds: [1] }],
    }],
    ["no agent ids", { kind: "identity-config-invalid", faults: [{ kind: "agent-identity-orphan", agentClientIds: [] }] }],
    ["an agent id parseAgentClientId refuses (empty)", {
      kind: "identity-config-invalid",
      faults: [{ kind: "agent-identity-missing", agentClientIds: ["fugue-agent-mail", ""] }],
    }],
    ["a shared identity without its id", {
      kind: "identity-config-invalid",
      faults: [{ kind: "agent-identity-shared", agentClientIds: ["a", "b"] }],
    }],
    ["a removed key other than ENTRA_CLIENT_ID", {
      kind: "identity-config-invalid",
      faults: [{ kind: "removed-key", key: "ENTRA_TENANT_ID", replacement: "x" }],
    }],
    ["a custody max that is not a number", {
      kind: "identity-config-invalid",
      faults: [{ kind: "custody-max-exceeds-run-ttl", maxSec: "7d", runTtlSec: 60 }],
    }],
    ["delegated authority unwired naming no capability", {
      kind: "identity-config-invalid",
      faults: [{ kind: "delegation-required-by-override", capabilities: [], missing: ["DELEGATED_SCOPE"] }],
    }],
    ["delegated authority unwired naming a key that does not wire delegation", {
      kind: "identity-config-invalid",
      faults: [{ kind: "delegation-required-by-override", capabilities: ["msgraph:a"], missing: ["REALM_JWT_ISSUER"] }],
    }],
    ["delegated authority unwired without its keys", {
      kind: "identity-config-invalid",
      faults: [{ kind: "delegation-required-by-override", capabilities: ["msgraph:a"] }],
    }],
  ])("refuses a malformed identity-config-invalid: %s", (_case, candidate) => {
    expect(parseHostError(candidate)).toBeUndefined();
  });
});

// ── run-authority-refused ────────────────────────────────────────────────────

describe("run-authority-refused (CT-1)", () => {
  test("the cases cover every refusal kind and every establishment reason", () => {
    expect(new Set<string>(REFUSALS.map((r) => r.kind))).toEqual(new Set(Object.keys(REFUSAL_KINDS)));
    expect(
      new Set(REFUSALS.flatMap((r) => (r.kind === "delegation-not-established" ? [r.reason] : []))),
    ).toEqual(new Set(NOT_ESTABLISHED_REASONS));
  });

  test("answers each refusal at the contract's status", () => {
    for (const [refusal, status] of CASES) {
      expect([refusal, httpStatusFor(refused(refusal))]).toEqual([refusal, status]);
    }
  });

  test("advertises no Retry-After", () => {
    for (const refusal of REFUSALS) expect(retryAfterSecondsFor(refused(refusal))).toBeUndefined();
  });

  test("is disclosed client-safe at every status, its curated line the message", () => {
    for (const [refusal, status] of CASES) {
      const error = refused(refusal);
      expect(discloseHostError(error)).toEqual({ kind: "client-safe", status, message: formatHostError(error) });
    }
  });

  test("every refusal has its own line", () => {
    const lines = REFUSALS.map((refusal) => formatHostError(refused(refusal)));
    for (const line of lines) expect(line).toStartWith("run authority refused: ");
    expect(new Set(lines).size).toBe(REFUSALS.length);
  });

  test("AS-022: delegated-token-required names the header, the audience and every requirement", () => {
    const line = formatHostError(refused({
      kind: "delegated-token-required",
      requirements: [ref("read", "msgraph:calendar.read"), ref("write", "msgraph:calendar.write")],
      audience: AUDIENCE,
    }));
    expect(line).toContain(HEADER);
    expect(line).toContain(AUDIENCE);
    for (const part of ["'read'", "'msgraph:calendar.read'", "'write'", "'msgraph:calendar.write'"]) expect(line).toContain(part);
  });

  test("reauthorization-token-required names the header and the audience", () => {
    const line = formatHostError(refused({ kind: "reauthorization-token-required", audience: AUDIENCE }));
    expect(line).toContain(HEADER);
    expect(line).toContain(AUDIENCE);
  });

  test("capability-unknown names every node and capability", () => {
    const line = formatHostError(refused({
      kind: "capability-unknown",
      capabilities: [ref("read", "msgraph:files.write"), ref("crm", "dynamics:write")],
    }));
    for (const part of ["'read'", "'msgraph:files.write'", "'crm'", "'dynamics:write'"]) expect(line).toContain(part);
  });

  test("names the failed check, the key, the field, the node and the DAG: never a claim value", () => {
    for (const reason of TOKEN_INVALID_REASONS) {
      expect(formatHostError(refused({ kind: "delegated-token-invalid", reason }))).toContain(`'${reason}'`);
    }
    expect(formatHostError(refused({ kind: "identity-binding-mismatch", field: "tid" }))).toContain("'tid'");
    expect(formatHostError(refused({ kind: "reauthorization-initiator-mismatch", field: "identity" }))).toContain("'identity'");
    expect(formatHostError(refused({ kind: "delegated-token-unexpected" }))).toContain(HEADER);
    const unconfigured = formatHostError(refused({
      kind: "delegation-unconfigured",
      missing: ["DELEGATED_CLIENT_APPS", "DELEGATED_SCOPE"],
    }));
    expect(unconfigured).toContain("DELEGATED_CLIENT_APPS");
    expect(unconfigured).toContain("DELEGATED_SCOPE");
    expect(formatHostError(refused({ kind: "agent-client-unmapped", dagId: dagId("mail-dag") }))).toContain("'mail-dag'");
    const requiresUser = formatHostError(refused({
      kind: "delegated-capability-requires-user",
      nodeId: nodeId("read"),
      capability: "msgraph:calendar.read",
    }));
    expect(requiresUser).toContain("'read'");
    expect(requiresUser).toContain("'msgraph:calendar.read'");
    for (const reason of NOT_ESTABLISHED_REASONS) {
      expect(formatHostError(refused({ kind: "delegation-not-established", reason }))).toContain(`'${reason}'`);
    }
  });

  test("is recognised at the throwing seam as a fresh, deeply frozen snapshot", () => {
    for (const refusal of REFUSALS) expectFreshFrozenSnapshot(refused(refusal));
  });

  test.each([
    ["no refusal", { kind: "run-authority-refused" }],
    ["an extra field", { kind: "run-authority-refused", refusal: { kind: "delegated-token-unexpected" }, dagId: "mail-dag" }],
    ["a refusal that is not an object", { kind: "run-authority-refused", refusal: "delegated-token-unexpected" }],
    ["an unknown refusal kind", { kind: "run-authority-refused", refusal: { kind: "delegated-token-expired" } }],
    ["an extra refusal field", { kind: "run-authority-refused", refusal: { kind: "delegated-token-unexpected", token: "eyJ" } }],
    ["no unknown capability", { kind: "run-authority-refused", refusal: { kind: "capability-unknown", capabilities: [] } }],
    ["a malformed node id", {
      kind: "run-authority-refused",
      refusal: { kind: "capability-unknown", capabilities: [{ nodeId: "bad id", capability: "msgraph:x" }] },
    }],
    ["a requirement with an extra field", {
      kind: "run-authority-refused",
      refusal: { kind: "capability-unknown", capabilities: [{ nodeId: "a", capability: "msgraph:x", mode: "app" }] },
    }],
    ["a non-string capability", {
      kind: "run-authority-refused",
      refusal: { kind: "delegated-capability-requires-user", nodeId: "a", capability: 7 },
    }],
    ["a malformed requiring node", {
      kind: "run-authority-refused",
      refusal: { kind: "delegated-capability-requires-user", nodeId: "bad id", capability: "msgraph:x" },
    }],
    ["a non-GUID audience", {
      kind: "run-authority-refused",
      refusal: { kind: "delegated-token-required", requirements: [{ nodeId: "a", capability: "msgraph:x" }], audience: "not-a-client" },
    }],
    ["no requirement", {
      kind: "run-authority-refused",
      refusal: { kind: "delegated-token-required", requirements: [], audience: AUDIENCE },
    }],
    ["a token-required refusal carrying the token", {
      kind: "run-authority-refused",
      refusal: {
        kind: "delegated-token-required",
        requirements: [{ nodeId: "a", capability: "msgraph:x" }],
        audience: AUDIENCE,
        token: "eyJ",
      },
    }],
    ["a requires-user refusal with an extra field", {
      kind: "run-authority-refused",
      refusal: { kind: "delegated-capability-requires-user", nodeId: "a", capability: "msgraph:x", mode: "delegated" },
    }],
    ["an unknown token check", { kind: "run-authority-refused", refusal: { kind: "delegated-token-invalid", reason: "nonce" } }],
    ["an unknown binding field", { kind: "run-authority-refused", refusal: { kind: "identity-binding-mismatch", field: "identity" } }],
    ["an unknown initiator field", { kind: "run-authority-refused", refusal: { kind: "reauthorization-initiator-mismatch", field: "sub" } }],
    ["a re-authorization audience that is no GUID", {
      kind: "run-authority-refused",
      refusal: { kind: "reauthorization-token-required", audience: "aud" },
    }],
    ["no missing key", { kind: "run-authority-refused", refusal: { kind: "delegation-unconfigured", missing: [] } }],
    ["an unknown missing key", {
      kind: "run-authority-refused",
      refusal: { kind: "delegation-unconfigured", missing: ["ENTRA_CLIENT_ID"] },
    }],
    ["a malformed DAG id", { kind: "run-authority-refused", refusal: { kind: "agent-client-unmapped", dagId: "bad:dag" } }],
    ["an unknown establishment reason", {
      kind: "run-authority-refused",
      refusal: { kind: "delegation-not-established", reason: "timeout" },
    }],
  ])("refuses a malformed run-authority-refused: %s", (_case, candidate) => {
    expect(parseHostError(candidate)).toBeUndefined();
  });

  test("property: every refusal round-trips the throwing seam and answers at its status, client-safe", async () => {
    await fc.assert(
      fc.property(refusalArb, (refusal) => {
        const error = refused(refusal);
        expect(parseHostError(error)).toEqual(error);
        expect(httpStatusFor(error)).toBe(statusOf(refusal));
        expect(discloseHostError(error).kind).toBe("client-safe");
      }),
    );
  });
});

// ── run-not-awaiting-reauthorization (AD-13, FR-027) ─────────────────────────

describe("run-not-awaiting-reauthorization (FR-027)", () => {
  const notAwaiting = { kind: "run-not-awaiting-reauthorization", runId: runId("run-9") } as const satisfies HostError;

  test("FR-027: a presentation for a run not awaiting re-authorization is a 409 conflict with no Retry-After", () => {
    expect(HOST_ERROR_KINDS).toMatchObject({ "run-not-awaiting-reauthorization": true });
    expect(httpStatusFor(notAwaiting)).toBe(409);
    expect(retryAfterSecondsFor(notAwaiting)).toBeUndefined();
  });

  test("FR-027: its line names the run and the state it is not in, and it is disclosed client-safe", () => {
    expect(formatHostError(notAwaiting)).toBe("run 'run-9' is not awaiting re-authorization");
    expect(discloseHostError(notAwaiting)).toEqual({ kind: "client-safe", status: 409, message: "run 'run-9' is not awaiting re-authorization" });
    expect(SERVER_STATUS_DISCLOSURE["run-not-awaiting-reauthorization"]).toBe("redacted");
  });

  test("is recognised at the throwing seam as a fresh, deeply frozen snapshot; a malformed run id is refused", () => {
    expectFreshFrozenSnapshot(notAwaiting);
    expect(parseHostError({ kind: "run-not-awaiting-reauthorization", runId: "bad id" })).toBeUndefined();
    expect(parseHostError({ kind: "run-not-awaiting-reauthorization" })).toBeUndefined();
  });
});
