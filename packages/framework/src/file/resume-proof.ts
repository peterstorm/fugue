// proveResumeAgreement — the pure ADR-0077 agreement proof behind
// `resumeFileJob` (`@fuguejs/framework/file`).
//
// The event log is authoritative; the checkpoint is a projection a crash may
// leave behind. This module proves the checkpoint agrees with the log and
// returns the state to resume from. Pure: the shell (`resume.ts`) hands in the
// strictly-read log and the raw checkpoint JSON (FR-011). `ADR-0077 step N`
// cites ADR-0077's own enumeration (1 read checkpoint → 8 checkpoint-corrupt);
// the lettered phases below and the numbered comments in the code are local.
//
//   a. Replay the log through the pure machine (never the executor,
//      FR-011/NFR-002). No checkpoint ⇒ resume from the replay.
//   b. Decode the checkpoint (JSON → canonical grammar → envelope →
//      schemaVersion → the caller's `parseCheckpoint`). Equal state keys
//      (ADR-0077 step 6) ⇒ resume from the replay (the log, not the
//      projection, FR-010).
//   c. Otherwise one O(n) pass folds the log comparing each strict-prefix state
//      key (genesis included) to the checkpoint's (ADR-0077 step 7). A match is
//      the benign append-before-checkpoint lag (runner FR-005) ⇒ resume from
//      the replay. Loom's `resumeProgram` re-replays prefixes, O(n²); the
//      result is the same.
//   d. Otherwise ⇒ `checkpoint-corrupt` naming both keys (ADR-0077 step 8,
//      FR-010).
//
// Failed states are never checkpointed, so a manufactured failed-state
// checkpoint matches no prefix (FR-012).
//
// Transition ordinal: split off `data` before `parseCheckpoint` and read by
// `parseCheckpointTransitions` (absent ⇒ genesis). One larger than the log is
// refused; the resumed run continues from the log's length, never the
// checkpoint's own.
//
// Totality (FR-040): the strict reader validates only record envelopes, so a
// hostile payload or state can make `machine.transition`, `machine.stateKey` or
// the caller's `parseCheckpoint` throw. Every throw and off-contract return is
// re-tagged `checkpoint-corrupt` naming the step; nothing untyped escapes.

import { join } from "node:path";
import { CHECKPOINT_FILE, EVENTS_DIR, JOURNAL_SCHEMA_VERSION } from "./layout.js";
import type { RawCheckpointJson } from "./event-log.js";
import { replayEvents, foldStep } from "../state-machine/replay.js";
import {
  deserializeValue,
  validateSerializedValueGrammar,
  MAX_SAFE_RECORD_DEPTH,
} from "../state-machine/serialize.js";
import {
  GENESIS_TRANSITIONS,
  parseCheckpointTransitions,
  parseTransitionOrdinal,
  TRANSITIONS_FIELD,
  type TransitionOrdinal,
} from "../state-machine/transition-ordinal.js";
import type { KernelCheckpoint, Machine, RecordedEvent } from "../state-machine/types.js";
import type { RunId } from "../types/ids.js";
import type { Result } from "../types/result.js";
import { ok, err } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import { frameworkError } from "../types/error-factories.js";
import { safeDiagnosticRender, safeErrorMessage } from "../types/safe-error.js";

/** Total mapper for every untrusted callback: any thrown value becomes `checkpoint-corrupt`. */
const guardCheckpointCorrupt = <T>(
  runId: RunId,
  source: string,
  callback: () => T,
): Result<T, FrameworkError> => {
  try {
    return ok(callback());
  } catch (thrown) {
    return err(
      frameworkError.checkpointCorrupt(
        runId,
        `${source}: ${safeErrorMessage(thrown)} (FR-040)`,
      ),
    );
  }
};

/** Guarded `machine.stateKey` call that must return a string. */
const guardedStateKey = (
  runId: RunId,
  source: string,
  callback: () => unknown,
): Result<string, FrameworkError> => {
  const attempted = guardCheckpointCorrupt(
    runId,
    `${source}: machine.stateKey threw`,
    callback,
  );
  if (!attempted.ok) return attempted;
  if (typeof attempted.value !== "string") {
    return err(
      frameworkError.checkpointCorrupt(
        runId,
        `${source}: machine.stateKey returned a non-string state key ${safeDiagnosticRender(attempted.value)} (FR-040)`,
      ),
    );
  }
  return ok(attempted.value);
};

const renderStateKey = (key: unknown): string =>
  typeof key === "string" ? key : safeDiagnosticRender(key);

/** Inputs to the agreement proof, acquired by the `resumeFileJob` shell. */
export interface ResumeProofArgs<S, E, C> {
  readonly runId: RunId;
  /** Used only to name paths in diagnostics. */
  readonly directory: string;
  /** The strictly-read event log (`readFileEvents`, FR-009). */
  readonly events: readonly RecordedEvent<unknown>[];
  /** Raw checkpoint contents, or `null` when absent. */
  readonly checkpointJson: RawCheckpointJson | null;
  readonly machine: Machine<S, E, C>;
  /** The empty-prefix state (ADR-0077 step 7). */
  readonly genesis: { state: S; context: C };
  /**
   * The caller's strict decoder for `data` (`{ state, context }`). An `err`
   * or a throw (the payload may be `undefined`, `42`, `null`…) becomes
   * `checkpoint-corrupt` naming `checkpoint.json`.
   */
  readonly parseCheckpoint: (data: unknown) => Result<{ state: S; context: C }, string>;
}

/** The checkpoint envelope as diagnostics name it: `transitions` is absent
 * only in a legacy checkpoint written before the kernel persisted ordinals. */
const CHECKPOINT_ENVELOPE_SHAPE = "{ schemaVersion, data: { state, context, transitions? } }";

interface CheckpointDecodeArgs<S, C> {
  readonly runId: RunId;
  readonly checkpointPath: string;
  readonly checkpointJson: RawCheckpointJson;
  readonly parseCheckpoint: (data: unknown) => Result<{ state: S; context: C }, string>;
}

/**
 * Split the kernel-owned ordinal off a checkpoint `data` payload. A non-object
 * payload goes to the caller's decoder unchanged, which refuses it.
 */
const splitCheckpointTransitions = (
  data: unknown,
): Result<{ readonly payload: unknown; readonly transitions: TransitionOrdinal }, string> => {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return ok({ payload: data, transitions: GENESIS_TRANSITIONS });
  }
  const transitions = parseCheckpointTransitions(data);
  if (!transitions.ok) return err(transitions.error.message);
  const payload = Object.fromEntries(Object.entries(data).filter(([key]) => key !== TRANSITIONS_FIELD));
  return ok({ payload, transitions: transitions.value });
};

/** Decode one checkpoint envelope. Gate order is part of the persistence
 * contract: raw JSON → grammar → deserialize → envelope → ordinal → payload. */
const decodeCheckpointData = <S, C>(
  args: CheckpointDecodeArgs<S, C>,
): Result<KernelCheckpoint<S, C>, FrameworkError> => {
  const { runId, checkpointPath, checkpointJson, parseCheckpoint } = args;
  const corruptCheckpoint = (message: string): Result<never, FrameworkError> =>
    err(frameworkError.checkpointCorrupt(runId, `${checkpointPath}: ${message}`));

  let rawEnvelope: unknown;
  try {
    rawEnvelope = JSON.parse(checkpointJson);
  } catch (error) {
    return corruptCheckpoint(`not valid JSON: ${safeErrorMessage(error)}`);
  }
  const grammar = validateSerializedValueGrammar(rawEnvelope, {
    rootPath: "checkpoint",
    maxDepth: MAX_SAFE_RECORD_DEPTH,
    initialDepth: 1,
  });
  if (!grammar.ok) {
    return corruptCheckpoint(
      `serialized checkpoint is not canonical: ${grammar.error}; the checkpoint is corrupt or hostile and resume fails closed (FR-009)`,
    );
  }
  const envelopeResult = guardCheckpointCorrupt(
    runId,
    `${checkpointPath}: deserializeValue threw while decoding a serializer-tagged value inside the checkpoint payload`,
    () => deserializeValue(rawEnvelope),
  );
  if (!envelopeResult.ok) return envelopeResult;
  const envelope = envelopeResult.value;
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
    return corruptCheckpoint(
      `checkpoint must be a JSON object with the shape ${CHECKPOINT_ENVELOPE_SHAPE}`,
    );
  }
  const record = envelope as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "schemaVersion" && key !== "data") {
      return corruptCheckpoint(
        `unknown top-level field ${JSON.stringify(key)} — the checkpoint envelope is exactly ${CHECKPOINT_ENVELOPE_SHAPE}`,
      );
    }
  }
  if (record.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    return corruptCheckpoint(
      `unsupported schemaVersion ${safeDiagnosticRender(record.schemaVersion)} — expected ${JOURNAL_SCHEMA_VERSION}`,
    );
  }
  if (!("data" in record)) {
    return corruptCheckpoint(
      `missing data payload — the checkpoint envelope is ${CHECKPOINT_ENVELOPE_SHAPE}`,
    );
  }
  const split = splitCheckpointTransitions(record.data);
  if (!split.ok) return corruptCheckpoint(split.error);
  const { payload, transitions } = split.value;
  const decodedAttempt = guardCheckpointCorrupt(
    runId,
    `${checkpointPath}: parseCheckpoint threw while decoding the checkpoint payload`,
    () => {
      const decoded = parseCheckpoint(payload);
      if (decoded === null || typeof decoded !== "object" || !("ok" in decoded)) {
        return {
          kind: "rejected",
          message: `parseCheckpoint returned a non-Result value ${safeDiagnosticRender(decoded)}; it must return ok(data) or err(message)`,
        } as const;
      }
      return decoded.ok
        ? ({ kind: "decoded", value: decoded.value } as const)
        : ({ kind: "rejected", message: safeErrorMessage(decoded.error) } as const);
    },
  );
  if (!decodedAttempt.ok) return decodedAttempt;
  return decodedAttempt.value.kind === "decoded"
    ? ok({
        state: decodedAttempt.value.value.state,
        context: decodedAttempt.value.value.context,
        transitions,
      })
    : corruptCheckpoint(decodedAttempt.value.message);
};

/**
 * The ordinal a resumed run continues from: the log's length. Every logged
 * dedup key carries an ordinal below it, so continuing from it can never
 * re-derive a logged key, whatever the checkpoint lags by.
 */
const resumedTransitions = (
  runId: RunId,
  events: readonly RecordedEvent<unknown>[],
): Result<TransitionOrdinal, FrameworkError> => {
  const ordinal = parseTransitionOrdinal(events.length);
  return ordinal.ok
    ? ordinal
    : err(frameworkError.checkpointCorrupt(runId, `event log length: ${ordinal.error.message}`));
};

/**
 * The ADR-0077 agreement proof (see the module header). `ok` carries the pure
 * replay of the log, stamped with the log's length as the ordinal; `err` is
 * `checkpoint-corrupt` naming the file/step. Never throws, never re-invokes
 * the executor, never performs I/O (FR-011).
 */
export const proveResumeAgreement = <S, E, C>(
  args: ResumeProofArgs<S, E, C>,
): Result<KernelCheckpoint<S, C>, FrameworkError> => {
  const { events } = args;
  const transitions = resumedTransitions(args.runId, events);
  if (!transitions.ok) return transitions;
  const proved = proveReplayedState(args);
  return proved.ok
    ? ok({ state: proved.value.state, context: proved.value.context, transitions: transitions.value })
    : proved;
};

/** The state half of the proof: the pure replay, once the checkpoint agrees. */
const proveReplayedState = <S, E, C>(
  args: ResumeProofArgs<S, E, C>,
): Result<{ state: S; context: C }, FrameworkError> => {
  const { runId, directory, events, checkpointJson, machine, genesis, parseCheckpoint } = args;

  // 1. Full replay: the state every resumable outcome returns.
  const replayResult = guardCheckpointCorrupt(
    runId,
    `${join(directory, EVENTS_DIR)}: machine.transition threw while replaying the event log (shared fold)`,
    () => replayEvents(events, machine, genesis),
  );
  if (!replayResult.ok) return replayResult;
  const replayed = replayResult.value;

  // 2. No checkpoint: the crash-before-first-checkpoint window.
  if (checkpointJson === null) return ok(replayed);

  // 3. Decode the checkpoint (ADR-0080: "checkpoint decode failure").
  const checkpointPath = join(directory, CHECKPOINT_FILE);
  const checkpointDataResult = decodeCheckpointData({
    runId,
    checkpointPath,
    checkpointJson,
    parseCheckpoint,
  });
  if (!checkpointDataResult.ok) return checkpointDataResult;
  const checkpointData = checkpointDataResult.value;

  // 3b. A checkpoint follows its event's append (FR-005) and is read before
  //     the log, so its ordinal can never exceed the log's length. Equality
  //     is not demanded: an executor that re-derives a different event after
  //     a crash leaves an extra record.
  if (checkpointData.transitions > events.length) {
    return err(
      frameworkError.checkpointCorrupt(
        runId,
        `${checkpointPath}: checkpoint records ${checkpointData.transitions} committed transitions but the event log holds ${events.length} (run ${runId}): a checkpoint is never ahead of its log (FR-005)`,
      ),
    );
  }

  // 4. Agreement (ADR-0077 step 6). Context is not compared: the log alone
  //    determines the resumed state (FR-010). Separate guards name which
  //    state's key threw.
  const replayedKeyResult = guardedStateKey(
    runId,
    `${checkpointPath}: full-agreement replayed-state comparison`,
    () => machine.stateKey(replayed.state),
  );
  if (!replayedKeyResult.ok) return replayedKeyResult;
  const checkpointKeyResult = guardedStateKey(
    runId,
    `${checkpointPath}: full-agreement decoded-checkpoint-state comparison`,
    () => machine.stateKey(checkpointData.state),
  );
  if (!checkpointKeyResult.ok) return checkpointKeyResult;
  const replayedKey = replayedKeyResult.value;
  const checkpointKey = checkpointKeyResult.value;
  if (checkpointKey === replayedKey) return ok(replayed);

  // 5. Strict-prefix scan (ADR-0077 step 7): genesis, then each prefix but the
  //    full one (decided in step 4). Uses `foldStep`, the same step
  //    `replayEvents` uses. Per-step guards name the exact step.
  const genesisKey = guardedStateKey(
    runId,
    `${checkpointPath}: empty-prefix benign-lag check on the genesis state`,
    () => machine.stateKey(genesis.state),
  );
  if (!genesisKey.ok) return genesisKey;
  if (genesisKey.value === checkpointKey) return ok(replayed);
  let current: { state: S; context: C } = {
    state: genesis.state,
    context: genesis.context,
  };
  for (const [i, event] of events.slice(0, -1).entries()) {
    const stepped = guardCheckpointCorrupt(
      runId,
      `${join(directory, EVENTS_DIR)}: machine.transition/fold threw at prefix-scan step ${i} (event index ${i}) of run ${runId} while comparing checkpoint ${renderStateKey(checkpointKey)} against the replay`,
      () => foldStep(current, event, machine),
    );
    if (!stepped.ok) return stepped;
    current = stepped.value;
    const prefixKey = guardedStateKey(
      runId,
      `${checkpointPath}: prefix-scan step ${i} intermediate replay-state comparison for run ${runId}`,
      () => machine.stateKey(current.state),
    );
    if (!prefixKey.ok) return prefixKey;
    if (prefixKey.value === checkpointKey) return ok(replayed);
  }

  // 6. Disagrees with every state the log passed through (FR-010).
  return err(
    frameworkError.checkpointCorrupt(
      runId,
      `checkpoint ${renderStateKey(checkpointKey)} vs replay ${renderStateKey(replayedKey)} (run ${runId}, ${directory}): the checkpoint matches no strict prefix of the event log — the one benign divergence is a lagging checkpoint equal to the replay of a strict prefix (kernel append-before-checkpoint window); any other mismatch is corruption (FR-010)`,
    ),
  );
};
