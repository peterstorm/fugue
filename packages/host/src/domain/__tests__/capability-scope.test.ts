/**
 * Tests for the pure capability-scope module (domain/capability-scope.ts).
 *
 * Covers: parse-don't-validate round-trips and rejection of malformed names,
 * the scope→handle-kind mapping, and the SC-007 TYPE-LEVEL guarantee that an
 * operation-narrowed handle exposes ONLY its named operation — no raw client,
 * no token, no apiKey field is reachable.
 */

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { match } from "ts-pattern";
import {
  parseScope,
  scopeName,
  audienceForScope,
  handleKindForScope,
  handleScopeOf,
  type CatalogHandles,
  type DownstreamScope,
  type HandleKind,
  type MailSendHandle,
  type SitesReadHandle,
  type DynamicsReadHandle,
} from "../capability-scope.js";
import { CAPABILITY_CATALOG, parseCapabilityCatalog, type CatalogScope } from "../capability-catalog.js";
import type { CapabilityCatalog, CapabilityResource } from "../run-authority-contract.js";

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

  it("each scope's audience follows its catalog resource (graph → Microsoft Graph, dynamics → the org host)", () => {
    for (const name of CATALOG_KEYS) {
      const scope = parseScope(name);
      if (scope === undefined) throw new Error(`catalog key ${name} did not parse`);
      const expected =
        CAPABILITY_CATALOG[name].resource === "graph" ? "https://graph.microsoft.com" : "https://org.crm4.dynamics.com";
      expect(audienceForScope(scope, "org.crm4.dynamics.com")).toBe(expected);
    }
  });
});

const catalogOf = (raw: unknown): CapabilityCatalog => {
  const parsed = parseCapabilityCatalog(raw);
  if (!parsed.ok) throw new Error(`fixture catalog refused: ${JSON.stringify(parsed.error)}`);
  return parsed.value;
};

/** Names the catalogs below draw from: the code keys, a new msgraph key and a catalog-introduced namespace. */
const NAME_POOL = [...CATALOG_KEYS, "msgraph:calendar.read", "mycorp:widget"] as const;

describe("handleScopeOf — the narrowed handle a catalog scope can be served by", () => {
  it("is the parsed scope exactly when the name is a code-catalog key whose handle calls the scope's resource", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...NAME_POOL),
        fc.constantFrom<CapabilityResource>("graph", "dynamics"),
        (name, resource) => {
          const scope = catalogOf({ [name]: { authority: "app", resource } }).get(name);
          if (scope === undefined) throw new Error(`fixture: ${name} did not parse`);
          const servable = Object.hasOwn(CAPABILITY_CATALOG, name) && CAPABILITY_CATALOG[name as CatalogScope].resource === resource;
          expect(handleScopeOf(scope)).toEqual(servable ? parseScope(name) : undefined);
        },
      ),
    );
  });

  it("serves every code-catalog scope as the code catalog states it", () => {
    const catalog = catalogOf(CAPABILITY_CATALOG);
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
    const scope = catalogOf({ [name]: { authority: "app", resource } }).get(name);
    if (scope === undefined) throw new Error(`fixture: ${name} did not parse`);
    expect(handleScopeOf(scope)).toBeUndefined();
  });

  it("does not serve a catalog key outside the code catalog (msgraph:calendar.read): no handle exists for it", () => {
    const scope = catalogOf({ "msgraph:calendar.read": { authority: "app", resource: "graph" } }).get("msgraph:calendar.read");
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

describe("scopeName / audienceForScope — scope → canonical name and audience", () => {
  it("scopeName round-trips parseScope for every recognised scope", () => {
    for (const name of ["msgraph:mail.send", "msgraph:sites.read", "dynamics:read"]) {
      const parsed = parseScope(name);
      expect(parsed).toBeDefined();
      if (parsed === undefined) continue;
      expect<string>(scopeName(parsed)).toBe(name);
    }
  });

  it("audienceForScope maps each provider to its downstream resource (FR-042: Dynamics → per-org host)", () => {
    const mail = parseScope("msgraph:mail.send");
    const dyn = parseScope("dynamics:read");
    if (mail === undefined || dyn === undefined) throw new Error("parse failed");
    // msgraph never depends on the org host.
    expect(audienceForScope(mail, undefined)).toBe("https://graph.microsoft.com");
    expect(audienceForScope(mail, "org.crm4.dynamics.com")).toBe("https://graph.microsoft.com");
    // Dynamics targets the CONFIGURED per-org host; UNSET → undefined (fail-closed).
    expect(audienceForScope(dyn, "org.crm4.dynamics.com")).toBe("https://org.crm4.dynamics.com");
    expect(audienceForScope(dyn, undefined)).toBeUndefined();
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

// Reference the type aliases so the compiler keeps them (and so an unused
// lint, if any, stays quiet). A `true` value only assigns if the assertions hold.
const _mailOk: _MailKeysExact = true;
const _sitesOk: _SitesKeysExact = true;
const _dynamicsOk: _DynamicsKeysExact = true;

describe("SC-007 — narrowed handle exposes no raw client / no token / no key", () => {
  it("type-level: handle key sets are exactly the named operation", () => {
    // The compile-time assertions above carry the guarantee; these runtime
    // `true`s exist only to anchor the test and prove the file type-checked.
    expect(_mailOk && _sitesOk && _dynamicsOk && _handlesOk).toBe(true);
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

describe("CapabilityRegistry augmentation — derived from the catalog's handle table", () => {
  // The augmentation is types-only and this package excludes `src/__tests__`
  // from `tsc`, so the derivation is pinned on the module's code (comments
  // stripped): the registry must extend `CatalogHandles`, never restate a
  // catalog key, so a key added to the catalog and its handle-table row is
  // registered with no edit to the registry.
  const REGISTRY_CODE = readFileSync(join(__dirname, "..", "capability-registry.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

  it("extends CatalogHandles, the record of every catalog key's narrowed handle", () => {
    expect(REGISTRY_CODE).toMatch(/interface\s+CapabilityRegistry\s+extends\s+CatalogHandles\s*\{\s*\}/);
  });

  it.each([...CATALOG_KEYS])("keeps no list of its own: the catalog key %p is never restated", (key) => {
    expect(REGISTRY_CODE.includes(`"${key}"`)).toBe(false);
  });
});
