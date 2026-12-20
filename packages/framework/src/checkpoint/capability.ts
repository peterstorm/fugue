// The `checkpointer` capability (F1 PR-B).
//
// Registered through ADR-0051's module augmentation rather than as a built-in
// on `BaseNodeContext`: `types/node.ts` importing `Checkpointer` would close an
// import cycle (`module-graph-acyclic.test.ts`). Augmenting from here keeps
// every edge pointing `checkpoint/` → `types/`.
//
// A map node saves each child under `{ index }` (ADR-0075) and on resume
// re-runs only indices with no durable entry (FR-F1-006/007). That needs a
// readable store; the host's `CheckpointWriter` is write-only.

import type { Checkpointer } from "./checkpointer.js";

declare module "../types/node.js" {
  interface CapabilityRegistry {
    /**
     * Durable, composite-addressable checkpoint storage. Distinct from the
     * write-only `ctx.checkpointWriter`: this port can be READ
     * (`load`), which is what makes partial-fan resume expressible.
     */
    readonly checkpointer: Checkpointer;
  }
}

// A value export, so the bundler cannot elide the module and its augmentation.
export const CHECKPOINTER_CAPABILITY = "checkpointer" as const;
