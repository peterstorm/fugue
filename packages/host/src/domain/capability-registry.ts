/**
 * CapabilityRegistry augmentation — registers every code-catalog capability as
 * a first-class capability (ADR-0051 module augmentation), derived from the
 * catalog's keys.
 *
 * A DAG node declares a downstream scope the same way it declares any other
 * capability: `requires: ["msgraph:mail.send"]`. For that to typecheck — and for
 * `ctx["msgraph:mail.send"]` to be typed as the narrowed `MailSendHandle` inside
 * the node's `run` — each code-catalog key (`CatalogScope`) must be a key on the
 * framework's `CapabilityRegistry`. This module adds them all at once: the
 * registry extends `CatalogHandles` (`capability-scope.ts`), the record of every
 * catalog key's narrowed handle, so a new catalog key is registered by adding it
 * to the catalog and its handle to the handle table, with no list kept here.
 *
 * THE SOUNDNESS LINK (C6): the capability authority
 * (`adapters/capability-authority.ts`) builds each handle via
 * `buildGraphHandle`, whose return type for a given scope is exactly the handle
 * named by `HandleForScope<scope>` (the type-level scope→handle map in
 * `capability-scope.ts`). Its assembled record (`handleRecordOf`) is widened to
 * the registry shape by a cast; the static assertion below makes that cast sound by
 * construction: every catalog key's registry entry equals the handle
 * `HandleForScope` assigns its scope. If an edit points a catalog key at the
 * wrong type (a raw client, the wrong handle) — here or in another augmentation
 * of the same key — THIS FILE fails to compile.
 *
 * This file is type-only: it emits no runtime code. It is part of the host
 * compilation (so the augmentation is globally visible), and the capability
 * authority imports it for its effect, so the dependency is explicit and the
 * augmentation can never be tree-shaken out of a consumer that mints handles.
 */

import type { CatalogHandles, HandleForScope, ScopeOf } from "./capability-scope.js";
import type { CatalogScope } from "./capability-catalog.js";
import type { CapabilityRegistry } from "@fuguejs/framework";

declare module "@fuguejs/framework" {
  /** Each code-catalog key → its operation-narrowed handle (FR-304). */
  interface CapabilityRegistry extends CatalogHandles {}
}

// ── Compile-time soundness assertion (C6) ───────────────────────────────────
// Each catalog key's `CapabilityRegistry` entry MUST equal the handle type the
// scope→handle map (`HandleForScope`) assigns its scope — which is exactly the
// type `buildGraphHandle` returns for that scope. If this errors, the registry
// and the capability authority's handles have drifted and its record cast is
// no longer sound; fix the handle table (do NOT loosen the assertion).

type _Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
  ? true
  : false;
type _StaticAssert<T extends true> = T;

type _RegistryWired = _StaticAssert<
  _Equal<
    { readonly [K in CatalogScope]: CapabilityRegistry[K] },
    { readonly [K in CatalogScope]: HandleForScope<ScopeOf<K>> }
  >
>;

// Reference the assertion so `noUnusedLocals`-style tooling keeps it (it is the
// whole point of the file). Exported as a single phantom marker.
export type CapabilityRegistryWired = [_RegistryWired];
