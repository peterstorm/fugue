// JobSeed — what a JobLike adapter's first checkpoint is built from: a fresh
// `{ state, context }` at genesis, or `{ resumed: checkpoint }` with its
// required ordinal. Keeping them apart stops a resumed run from silently
// restarting at genesis and re-deriving dedup keys an earlier slice logged.

import { type Result, ok, err } from "../types/result.js";
import {
  GENESIS_TRANSITIONS,
  parseTransitionOrdinal,
  TRANSITIONS_FIELD,
} from "./transition-ordinal.js";
import type { KernelCheckpoint } from "./types.js";

/** A run that has committed nothing yet: it starts at the genesis ordinal. */
export interface FreshJobSeed<S, C> {
  readonly state: S;
  readonly context: C;
  /** Forbidden: a fresh run's ordinal is genesis. Seed a resumed run as `{ resumed }`. */
  readonly transitions?: never;
  readonly resumed?: never;
}

/** A run continuing a durable job, from that job's checkpoint and its ordinal. */
export interface ResumedJobSeed<S, C> {
  readonly resumed: KernelCheckpoint<S, C>;
  readonly state?: never;
  readonly context?: never;
}

/** The seed of a `JobLike` adapter: a fresh run, or a resumed checkpoint. */
export type JobSeed<S, C> = FreshJobSeed<S, C> | ResumedJobSeed<S, C>;

const RESUMED_FIELD = "resumed";

const isPlainObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The seed's arm is decided by an OWN `resumed` field, never an inherited one. */
const isResumedSeed = <S, C>(seed: JobSeed<S, C>): seed is ResumedJobSeed<S, C> =>
  Object.hasOwn(seed, RESUMED_FIELD);

/**
 * Parse a seed into the starting checkpoint; untyped callers can pass anything.
 * A fresh seed with an own `transitions` is refused, and a resumed ordinal must
 * parse (absent is refused, never defaulted).
 */
export const parseJobSeed = <S, C>(seed: JobSeed<S, C>): Result<KernelCheckpoint<S, C>, string> => {
  if (!isPlainObject(seed)) {
    return err("a job seed must be { state, context } for a fresh run or { resumed: checkpoint }");
  }
  if (!isResumedSeed(seed)) {
    if (Object.hasOwn(seed, TRANSITIONS_FIELD)) {
      return err(
        "a fresh job seed starts at the genesis ordinal and carries no transitions; seed a resumed run as { resumed: checkpoint }",
      );
    }
    return ok({ state: seed.state, context: seed.context, transitions: GENESIS_TRANSITIONS });
  }
  if (Object.hasOwn(seed, "state") || Object.hasOwn(seed, "context")) {
    return err("a job seed is either fresh { state, context } or { resumed: checkpoint }, not both");
  }
  const checkpoint = seed.resumed;
  if (!isPlainObject(checkpoint)) {
    return err("a resumed job seed's checkpoint must be a { state, context, transitions } object");
  }
  const transitions = parseTransitionOrdinal(checkpoint.transitions);
  if (!transitions.ok) return err(`resumed checkpoint: ${transitions.error}`);
  return ok({ state: checkpoint.state, context: checkpoint.context, transitions: transitions.value });
};
