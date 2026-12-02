/**
 * Tests for the pure capability-scope module (domain/capability-scope.ts).
 *
 * Covers: parse-don't-validate round-trips and rejection of malformed names,
 * the scope→handle-kind mapping, and the SC-007 TYPE-LEVEL guarantee that an
 * operation-narrowed handle exposes ONLY its named operation — no raw client,
 * no token, no apiKey field is reachable.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { match } from "ts-pattern";
import type { CapabilityRegistry } from "@fuguejs/framework";
import {
  parseScope,
  scopeName,
  handleKindForScope,
  handleScopeOf,
  servingScopeOf,
  type CatalogHandles,
  type DownstreamScope,
  type HandleKind,
  type MailSendHandle,
  type SitesReadHandle,
  type DynamicsReadHandle,
} from "../capability-scope.js";
import { CAPABILITY_CATALOG, admittedCapabilityOf, type CatalogScope } from "../capability-catalog.js";
import { gateAdmitted } from "../capability-gate.js";
import type { GatedCapability } from "../capability-authority-contract.js";
import type { CapabilityResource } from "../run-authority-contract.js";
import { parsedCatalog } from "./fixtures.js";

const CATALOG_KEYS = Object.keys(CAPABILITY_CATALOG) as readonly CatalogScope[];

describe("parseScope — derived from the code catalog's keys", () => {
  it("recognises exactly the code catalog's keys", () => {
    fc.assert(
      fc.property(fc.oneof(fc.constantFrom(...CATALOG_KEYS), fc.string()), (name) => {
        expect(parseScope(name) !== undefined).toBe(Object.hasOwn(CAPABILITY_CATALOG, name));
      }),
    );
  });

  it("every catalog key round-trips through scopeName", () => {
    for (const name of CATALOG_KEYS) {
      const scope = parseScope(name);
      expect(scope !== undefined && scopeName(scope)).toBe(name);
    }
  });

  it.each(["__proto__", "constructor", "toString", "hasOwnProperty", "msgraph:__proto__", "msgraph:constructor"])(
    "reads the inherited-property name %p as absence, never as a catalog key",
    (name) => {
      expect(parseScope(name)).toBeUndefined();
    },
  );
});

/** Names the catalogs below draw from: the code keys, a new msgraph key and a catalog-introduced namespace. */
const NAME_POOL = [...CATALOG_KEYS, "msgraph:calendar.read", "mycorp:widget"] as const;

/** Whether the code catalog has a handle for `name` that calls `resource`, written out independently of the module. */
const servedAt = (name: string, resource: CapabilityResource): boolean =>
  Object.hasOwn(CAPABILITY_CATALOG, name) && CAPABILITY_CATALOG[name as CatalogScope].resource === resource;

const DYN_HOST = "org.crm4.dynamics.com";

/** A capability gated the way the mint path gates one: a catalog entry stated against `resource`, admitted, then gated. */
const gatedAgainst = (name: string, resource: CapabilityResource, dynamicsOrgHost: string = DYN_HOST): GatedCapability => {
  const scope = parsedCatalog({ [name]: { authority: "app", resource } }).get(name);
  if (scope === undefined) throw new Error(`fixture: ${name} did not parse`);
  const decision = gateAdmitted(admittedCapabilityOf(scope), new Set([name]), dynamicsOrgHost);
  if (decision.kind !== "gated") throw new Error(`fixture: ${name} did not gate`);
  return decision.gated;
};

describe("servingScopeOf — the narrowed handle a gated capability is served by", () => {
  it("is the parsed scope exactly when the name is a code-catalog key whose handle calls the admitted resource", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...NAME_POOL),
        fc.constantFrom<CapabilityResource>("graph", "dynamics"),
        fc.constantFrom(DYN_HOST, "graph.microsoft.com"),
        (name, resource, host) => {
          expect(servingScopeOf(gatedAgainst(name, resource, host))).toEqual(servedAt(name, resource) ? parseScope(name) : undefined);
        },
      ),
    );
  });

  it("serves every code-catalog capability gated as the code catalog states it", () => {
    for (const name of CATALOG_KEYS) {
      expect(servingScopeOf(gatedAgainst(name, CAPABILITY_CATALOG[name].resource))).toEqual(parseScope(name));
    }
  });

  it.each([
    ["msgraph:mail.send", "dynamics"],
    ["msgraph:sites.read", "dynamics"],
    ["dynamics:read", "graph"],
  ] as const)("does not serve %p admitted against the %p resource: the token's audience is not the one its handle calls", (name, resource) => {
    expect(servingScopeOf(gatedAgainst(name, resource))).toBeUndefined();
  });

  it("does not serve msgraph:mail.send admitted against dynamics even when the org host spells Graph's audience", () => {
    const gated = gatedAgainst("msgraph:mail.send", "dynamics", "graph.microsoft.com");
    expect<string>(gated.audience).toBe("https://graph.microsoft.com");
    expect(servingScopeOf(gated)).toBeUndefined();
  });

  it("does not serve a gated key outside the code catalog (msgraph:calendar.read): no handle exists for it", () => {
    expect(servingScopeOf(gatedAgainst("msgraph:calendar.read", "graph"))).toBeUndefined();
  });
});

describe("handleScopeOf — the narrowed handle a catalog scope can be served by", () => {
  it("is the parsed scope exactly when the name is a code-catalog key whose handle calls the scope's resource", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...NAME_POOL),
        fc.constantFrom<CapabilityResource>("graph", "dynamics"),
        (name, resource) => {
          const scope = parsedCatalog({ [name]: { authority: "app", resource } }).get(name);
          if (scope === undefined) throw new Error(`fixture: ${name} did not parse`);
          expect(handleScopeOf(scope)).toEqual(servedAt(name, resource) ? parseScope(name) : undefined);
        },
      ),
    );
  });

  it("serves every code-catalog scope as the code catalog states it", () => {
    const catalog = parsedCatalog(CAPABILITY_CATALOG);
    for (const name of CATALOG_KEYS) {
      const scope = catalog.get(name);
      if (scope === undefined) throw new Error(`fixture: ${name} did not parse`);
      expect(handleScopeOf(scope)).toEqual(parseScope(name));
    }
  });

  it.each([
    ["msgraph:mail.send", "dynamics"],
    ["msgraph:sites.read", "dynamics"],
    ["dynamics:read", "graph"],
  ] as const)("does not serve %p stated against the %p resource: its handle calls the other one", (name, resource) => {
    const scope = parsedCatalog({ [name]: { authority: "app", resource } }).get(name);
    if (scope === undefined) throw new Error(`fixture: ${name} did not parse`);
    expect(handleScopeOf(scope)).toBeUndefined();
  });

  it("does not serve a catalog key outside the code catalog (msgraph:calendar.read): no handle exists for it", () => {
    const scope = parsedCatalog({ "msgraph:calendar.read": { authority: "app", resource: "graph" } }).get("msgraph:calendar.read");
    if (scope === undefined) throw new Error("fixture: msgraph:calendar.read did not parse");
    expect(handleScopeOf(scope)).toBeUndefined();
  });
});

describe("parseScope — parse-don't-validate", () => {
  it("round-trips msgraph:mail.send into a typed scope", () => {
    expect(parseScope("msgraph:mail.send")).toEqual({ provider: "msgraph", operation: "mail.send" });
  });

  it("round-trips msgraph:sites.read", () => {
    expect(parseScope("msgraph:sites.read")).toEqual({ provider: "msgraph", operation: "sites.read" });
  });

  it("round-trips dynamics:read", () => {
    expect(parseScope("dynamics:read")).toEqual({ provider: "dynamics", operation: "read" });
  });

  it.each([
    ["", "empty"],
    ["msgraph", "no operation"],
    ["msgraph:", "trailing colon, empty operation"],
    [":mail.send", "leading colon, empty provider"],
    ["msgraph:unknown.op", "unknown operation"],
    ["dynamics:write", "operation not granted on this provider"],
    ["unknownprovider:read", "unknown provider"],
    ["msgraph:mail.send:extra", "extra segment — operation 'mail.send:extra' unknown"],
  ])("reads malformed/unknown name %p (%s) as first-class absence", (name) => {
    // "Not a downstream scope" is classification, not failure (FR-503 shape):
    // plain capability names flow through this parser routinely.
    expect(parseScope(name)).toBeUndefined();
  });

  it("parse is the ONLY constructor — every produced scope is recognised", () => {
    const names = ["msgraph:mail.send", "msgraph:sites.read", "dynamics:read"];
    for (const n of names) {
      expect(parseScope(n)).toBeDefined();
    }
  });
});

describe("scopeName — scope → canonical name", () => {
  it("scopeName round-trips parseScope for every recognised scope", () => {
    for (const name of ["msgraph:mail.send", "msgraph:sites.read", "dynamics:read"]) {
      const parsed = parseScope(name);
      expect(parsed).toBeDefined();
      if (parsed === undefined) continue;
      expect<string>(scopeName(parsed)).toBe(name);
    }
  });
});

describe("handleKindForScope — exhaustive scope→handle mapping", () => {
  it("maps each recognised scope to its handle kind", () => {
    const cases: ReadonlyArray<[DownstreamScope, HandleKind]> = [
      [{ provider: "msgraph", operation: "mail.send" }, "mail.send"],
      [{ provider: "msgraph", operation: "sites.read" }, "sites.read"],
      [{ provider: "dynamics", operation: "read" }, "dynamics.read"],
    ];
    for (const [scope, kind] of cases) {
      expect(handleKindForScope(scope)).toBe(kind);
    }
  });

  it("composes with parseScope end-to-end", () => {
    const r = parseScope("msgraph:mail.send");
    expect(r).toBeDefined();
    if (r !== undefined) expect(handleKindForScope(r)).toBe("mail.send");
  });
});

// ───────────────────────────────────────────────────────────────────────────
// SC-007: TYPE-LEVEL assertion — the narrowed handle exposes ONLY its named
// operation. 0 raw-client fields, 0 token/key fields reachable. These checks
// are compile-time: if a `client`/`token`/`apiKey` member ever appeared on a
// handle, the `@ts-expect-error` lines would stop erroring and the test would
// fail to compile. The `Equal<keyof Handle, ...>` assertions pin the exact
// member set, leaving no escape hatch.
// @satisfies SC-007 @satisfies FR-304 @satisfies FR-305
// ───────────────────────────────────────────────────────────────────────────

type _Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
  ? true
  : false;
type _Expect<T extends true> = T;

// MailSendHandle exposes EXACTLY `sendMail` and nothing else.
type _MailKeysExact = _Expect<_Equal<keyof MailSendHandle, "sendMail">>;
// SitesReadHandle exposes EXACTLY `readSite`.
type _SitesKeysExact = _Expect<_Equal<keyof SitesReadHandle, "readSite">>;
// DynamicsReadHandle exposes EXACTLY `read`.
type _DynamicsKeysExact = _Expect<_Equal<keyof DynamicsReadHandle, "read">>;
// The handle table is keyed by exactly the code catalog's keys: a catalog key
// without a handle, or a handle without a catalog key, fails to compile.
type _HandlesCoverCatalog = _Expect<_Equal<keyof CatalogHandles, CatalogScope>>;
const _handlesOk: _HandlesCoverCatalog = true;
// The CapabilityRegistry augmentation (capability-registry.ts) registers every
// catalog key as exactly its handle-table entry: a key missing from the
// registry, or registered as another type, fails to compile.
type _RegistryIsCatalogHandles = _Expect<_Equal<Pick<CapabilityRegistry, CatalogScope>, CatalogHandles>>;
const _registryOk: _RegistryIsCatalogHandles = true;

// Reference the type aliases so the compiler keeps them (and so an unused
// lint, if any, stays quiet). A `true` value only assigns if the assertions hold.
const _mailOk: _MailKeysExact = true;
const _sitesOk: _SitesKeysExact = true;
const _dynamicsOk: _DynamicsKeysExact = true;

describe("SC-007 — narrowed handle exposes no raw client / no token / no key", () => {
  it("type-level: handle key sets are exactly the named operation", () => {
    // The compile-time assertions above carry the guarantee; these runtime
    // `true`s exist only to anchor the test and prove the file type-checked.
    expect(_mailOk && _sitesOk && _dynamicsOk && _handlesOk && _registryOk).toBe(true);
  });

  it("type-level: accessing .client / .token / .apiKey on a handle is a compile error", () => {
    // A structurally-typed stub satisfying ONLY the operation surface.
    const mail: MailSendHandle = {
      sendMail: async (m) =>
        match(m)
          .otherwise(() => ({ ok: true as const, value: { messageId: "id" } })),
    };
    // @ts-expect-error — SC-007: no raw downstream client is reachable.
    void mail.client;
    // @ts-expect-error — FR-305: no raw token is reachable.
    void mail.token;
    // @ts-expect-error — FR-305: no vendor API key is reachable.
    void mail.apiKey;

    // The named operation IS reachable (sanity: the surface is not empty).
    expect(typeof mail.sendMail).toBe("function");
  });
});
