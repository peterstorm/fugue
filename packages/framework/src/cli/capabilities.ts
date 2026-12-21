// fugue capabilities — the built-in capability catalogue (derived from the
// registry, so it cannot drift) plus how to obtain adapter-provided ones.
// Pure; the bin entry does the I/O.

import { BUILTIN_CAPABILITY_KEYS, BUILTIN_CAPABILITY_INFO } from "../types/node.js";
import type { CapabilitiesResult } from "./types.js";

export const runCapabilities = (): CapabilitiesResult => ({
  ok: true,
  builtin: BUILTIN_CAPABILITY_KEYS.map((name) => ({
    name,
    description: BUILTIN_CAPABILITY_INFO[name].description,
    clientType: BUILTIN_CAPABILITY_INFO[name].clientType,
    reference: BUILTIN_CAPABILITY_INFO[name].reference,
  })),
  custom: {
    mechanism:
      "Adapter packages (e.g. @fuguejs/fs and @fuguejs/ms-graph provide `documents`; @fuguejs/pg provides `db`) augment the `CapabilityRegistry` interface via TypeScript module augmentation and ship a `CapabilityHandle` that the host wires at boot.",
    howToDeclare:
      "Add the capability name to a node's `requires: [...] as const`. The matching `ctx.<name>` is then typed non-null inside `run`. Import the adapter (or its port package) so the augmented name is visible to the type checker.",
    discover:
      "The built-ins above are always part of the registry. Whether an adapter-provided capability is available is a property of the deployment — it exists only if the host registered its CapabilityHandle. Run `fugue describe <dag>` to see which capabilities a specific DAG requires.",
    seeAlso: [
      // Shipped in the installed packages — resolvable from a consumer repo.
      "@fuguejs/document-source/docs/llm-document-source.md",
      "@fuguejs/framework/docs/adapter-authoring.md",
      // Design rationale (fugue monorepo only — not shipped):
      "fugue: docs/adr/0051-extensible-capability-registry.md",
      "fugue: docs/adr/0052-document-source-capability.md",
    ],
  },
});
