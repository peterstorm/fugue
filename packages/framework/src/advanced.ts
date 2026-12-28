// @fuguejs/framework/advanced — kernel-mode entrypoints and transition
// primitives for custom machines; kept off the main barrel deliberately.

export { runDagAsWorkerJob, runResumableDagJob } from "./executor/run-dag.js";
export type { BackgroundResult, StatefulOutcome, WorkerJobOutcome } from "./executor/run-dag.js";

export { compileDagToMachine } from "./dag-runtime/machine.js";
export { buildDagExecutor } from "./dag-runtime/executor.js";
export { dagTransition, isGatePhase } from "./dag-runtime/transition.js";

// Persistence bridge (ADR-0060): a durable host wiring a DAG run onto its own
// store (not BullMQ job-data) uses `persistDagContext` to seed a closure-free,
// fingerprint-bound checkpoint. `wrapDagJobLike` re-injects live DAG-derived
// fields on read, so the persisted context carries plain data only.
export { parsePersistedDagContext, persistDagContext, stripNonPersistable, wrapDagJobLike } from "./dag-runtime/persistence.js";
// The parser of a whole stored checkpoint, for a store that keeps its own bytes.
export { parseDagCheckpoint } from "./dag-runtime/checkpoint-envelope.js";
export type { CorruptCheckpointPart } from "./dag-runtime/checkpoint-envelope.js";
export type { PersistedDagContext, ResumeCheck, WrappedDagJobLike } from "./dag-runtime/persistence.js";

/** Topological sort into parallel-executable waves; `Result` on cycle. */
export { topoSort } from "./shared/topo.js";
