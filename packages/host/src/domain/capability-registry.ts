/**
 * CapabilityRegistry augmentation (ADR-0051): every code-catalog key becomes a framework
 * capability typed as its narrowed handle, so `requires: ["msgraph:mail.send"]` typechecks and
 * `ctx["msgraph:mail.send"]` is a `MailSendHandle`. Derived from `CatalogHandles`; no list here.
 *
 * Soundness link (C6): the capability authority widens its assembled handle record
 * (`handleRecordOf`) to the registry shape by a cast. The static assertion below makes that
 * cast sound: every key's registry entry must equal the handle `HandleForScope` (and so
 * `buildGraphHandle`) assigns its scope. A key pointed at the wrong type, here or in another
 * augmentation, fails to compile.
 *
 * Type-only. The capability authority imports it for its effect so the augmentation cannot be
 * tree-shaken out.
 */

import type { CatalogHandles, HandleForScope, ScopeOf } from "./capability-scope.js";
import type { CatalogScope } from "./capability-catalog.js";
import type { CapabilityRegistry } from "@fuguejs/framework";

declare module "@fuguejs/framework" {
  /** Each code-catalog key → its operation-narrowed handle (FR-304). */
  interface CapabilityRegistry extends CatalogHandles {}
}

// If this errors, fix the handle table; do not loosen the assertion.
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

// Exported so unused-type tooling keeps the assertion.
export type CapabilityRegistryWired = [_RegistryWired];
