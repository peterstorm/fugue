// State-machine kernel types — pure machine, executor, event journal, job handle

import type { RunId } from "../types/ids.js";
import type { TransitionOrdinal } from "./transition-ordinal.js";
export type { RunId };
export type { TransitionOrdinal };

// FR-001: Pure state-machine definition
export interface Machine<S, E, C> {
  readonly transition: (state: S, event: E, context: C) => { state: S; context: C };
  readonly isTerminal: (state: S) => boolean;
  /** Distinct from isTerminal — needed for don't-checkpoint-failed invariant (FR-005) */
  readonly isFailed: (state: S) => boolean;
  /**
   * Halt predicate (ADR-0060): a halted state is non-terminal and non-failed,
   * but the runner stops after checkpointing it, so a run can park (e.g. at a
   * human gate) and a later re-enqueue resumes from the persisted state.
   */
  readonly isHalted?: (state: S) => boolean;
  readonly stateProgress: (state: S) => number; // 0..100
  /**
   * Classify a transition as a retry, for trace outcomes only. Defaults to
   * self-loop detection by state key; machines whose retries cross phases
   * (the DAG machine's `running → retrying`) must implement it.
   */
  readonly isRetryTransition?: (prevState: S, nextState: S) => boolean;
  /**
   * Structural keyer for dedup-key derivation and retry classification; must
   * be stable for structurally equal states (`JSON.stringify` is not, for
   * `Map`/`Set`/`Date`).
   *
   * A key must not start with decimal digits followed by `|`: such a key is the
   * one way a pre-ordinal checkpoint resumed at genesis could re-derive a dedup
   * key its run already logged (`parseCheckpointTransitions`). Starting every
   * key with a letter rules it out.
   */
  readonly stateKey: (state: S) => string;
}

// FR-002: Side-effect dispatcher — returns an event, not a state
export type Executor<S, E, C> = (state: S, context: C) => Promise<E>;

/**
 * What a `JobLike` checkpoints after every committed transition: the machine
 * state and context, and `transitions`, how many transitions the run has
 * committed (the next transition's ordinal). A durable adapter persists all
 * three and parses `transitions` back with `parseCheckpointTransitions`.
 */
export interface KernelCheckpoint<S, C> {
  readonly state: S;
  readonly context: C;
  readonly transitions: TransitionOrdinal;
}

// FR-003: Abstract job handle — checkpoint + progress + event-log writes
export interface JobLike<S, E = unknown, C = unknown> {
  /** The last checkpoint, `transitions` included: a run call resumes from it. */
  readonly data: KernelCheckpoint<S, C>;
  /** Durably replace the checkpoint; `transitions` is the count after the transition just appended. */
  updateData(d: KernelCheckpoint<S, C>): Promise<void>;
  updateProgress(pct: number): Promise<void>;
  /**
   * Append an event to the durable log. With `dedupKey`, a second call with the
   * same key must be a no-op for this job's stream: it makes a crash between
   * `appendEvent` and `updateData` idempotent. Adapters without dedup ignore it
   * and accept a small at-least-once window.
   */
  appendEvent(event: E, dedupKey?: string): Promise<void>;
}

/**
 * Event-log envelope: a domain event plus the wall-clock time it was committed,
 * stamped by every `JobLike.appendEvent` implementation alike.
 */
export interface RecordedEvent<E> {
  /** ms-since-epoch when the event was appended to the durable log. */
  readonly recordedAtMs: number;
  readonly event: E;
  /**
   * `true` when `recordedAtMs` was synthesised (e.g. `0` after a malformed Redis
   * Stream entry ID); forensic time-range queries should skip it. Omitted on
   * real timestamps.
   */
  readonly synthetic?: boolean;
}

// FR-012: beforeExecute hook — returning false aborts the run
// FR-006: classifyError + errorEventOf for typed error wrapping
export interface KernelRunOpts<S, E, C> {
  beforeExecute?: ((state: S, context: C) => boolean) | undefined;
  classifyError?: ((error: unknown) => { retriable: boolean; message: string }) | undefined;
  onTrace?: ((t: TraceEvent<S, E>) => void) | undefined;
  /** Adapter from classified error to typed event E — REQUIRED for FR-006 wrapping */
  errorEventOf: (classified: { retriable: boolean; message: string }) => E;
  /** Clock for `TraceEvent.durationMs`; defaults to `Date.now`. */
  now?: (() => number) | undefined;
  /**
   * Deterministic per-transition dedup key: `ordinal` is the prior
   * checkpoint's `transitions`, `prevStateKey` the prior state's key. Injected
   * by the shell so the kernel stays runtime-agnostic (no node:crypto); a
   * shell keyer digests `transitionDedupPreimage(ordinal, prevStateKey,
   * event)`. When omitted, the runner uses that preimage verbatim (unique, but
   * unbounded and `|`-bearing).
   */
  computeDedupKey?: (ordinal: TransitionOrdinal, prevStateKey: string, event: E) => string;
  /** Logger for kernel-internal warnings (e.g. onTrace threw); defaults to silent. */
  logger?: { warn: (msg: string, ...args: unknown[]) => void; error: (msg: string, ...args: unknown[]) => void };
  /**
   * Called after a transition's post-state is durably checkpointed, for an
   * effect that must follow durability — e.g. consuming a human decision only
   * once the post-gate state is persisted, so a crash before the checkpoint
   * re-reads it on resume (ADR-0060). A throw propagates (the shell may need to
   * fail closed). Not called for terminal-failed transitions (FR-005).
   */
  onCommitted?: ((args: { prevState: S; event: E; state: S; context: C }) => void | Promise<void>) | undefined;
}

// AD-4: Post-transition trace event with FROM + TO state. Abort traces
// (outcome: "skipped") have no event: the executor was never invoked.
export interface TraceEvent<S, E> {
  readonly state: S;       // FROM
  readonly event?: E;
  readonly nextState: S;   // TO
  readonly outcome: "success" | "retry" | "skipped" | "failed";
  readonly durationMs: number;
  readonly timestamp: Date;
}
