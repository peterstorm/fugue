// proveResumeAgreement — the pure ADR-0077 agreement proof, extracted from the
// `resumeFileJob` filesystem shell (`@fuguejs/framework/file`).
//
// The event log is the single authoritative record of a run's history; the
// checkpoint is a projection that a crash may legitimately leave behind. This
// module PROVES the stored checkpoint agrees with the log and returns the
// state a run must resume from. It is PURE: no I/O, no executor, no side
// effects — the shell (`resume.ts`) acquires the two durable representations
// (the strictly-read event log and the raw checkpoint JSON) and hands them
// in; every outcome here is decideable from those inputs alone (FR-011).
//
// The proof (ADR-0077). Step numbers cited as `ADR-0077 step N` in this module and
// its tests follow ADR-0077's shipped-implementation enumeration (1 read
// checkpoint → 8 checkpoint-corrupt; agreement = 6, strict-prefix/genesis lag = 7):
//
//   1. Full replay through the PURE machine (`replayEvents` — the executor
//      is never re-invoked, FR-011/NFR-002) ⇒ `replayed`. No checkpoint.json
//      ⇒ resume from `replayed` (the benign crash-before-first-checkpoint
//      case — the log alone proves state).
//   2. Decode the checkpoint envelope (raw-JSON parse + the shared complete
//      canonical serializer-grammar gate, parity with the strict record
//      codec's `tryParseEventRecordJson` seam, + object-shape gate + closed
//      top-level-field-set gate + JOURNAL_SCHEMA_VERSION gate + the
//      caller's strict `parseCheckpoint` on the data payload — changes at
//      the checkpointer call site fail closed loudly) and compare state
//      keys: `machine.stateKey(checkpoint.state) ===
//      machine.stateKey(replayed.state)` ⇒ agreement, resume from
//      `replayed` (the log, not the projection, is the resumed state —
//      FR-010).
//   3. Otherwise, one additional O(n) pass folds the log while comparing each
//      intermediate state key to the checkpoint key. If the checkpoint
//      equals the replay of ANY strict prefix of the log (including the
//      empty prefix = genesis) ⇒ benign lag — the kernel's
//      append-before-checkpoint window (runner FR-005) — ⇒ resume from
//      `replayed`. The single-pass formulation is semantically identical to
//      Loom's proven `resumeProgram` (which re-replays prefixes — O(n²) on
//      the disagree path, i.e. on every crash-window resume) but runs the
//      lag test once per transition, O(n). A checkpoint matching any strict
//      prefix is by definition a state the run genuinely occupied —
//      accepting it never masks corruption, because the log alone determines
//      the resumed state.
//   4. Otherwise the checkpoint disagrees with every state the log provably
//      passed through ⇒ corruption ⇒ fail closed: `checkpoint-corrupt` with
//      a message naming `checkpoint <key> vs replay <key>` (plus runId) —
//      precise enough to diagnose the disagreement (FR-010).
//
// Terminal-failed states are never checkpointed (kernel FR-005 discipline,
// preserved unchanged: a failed transition appends nothing and checkpoints
// nothing), so the fingerprint of the failed state appears in no prefix
// replay — the proof above rejects a manufactured failed-state checkpoint
// against the log, and a real crash can never leave one behind (FR-012).
//
// Transition ordinal: the checkpoint `data` carries the kernel's
// `transitions` next to `state` and `context`. The proof splits it off before
// the caller's `parseCheckpoint` (which decodes `{ state, context }` only) and
// reads it with the kernel's one checkpoint-ordinal parser,
// `parseCheckpointTransitions`: a present-but-invalid one is refused, and an
// absent one (a legacy checkpoint written before ordinals) reads as genesis,
// exactly as every other adapter reads it. An ordinal larger than the log is
// refused (a checkpoint is never ahead of its log). The resumed run continues
// from the LOG's length, the ordinal every logged dedup key is below — never
// the checkpoint's own.
//
// Totality (FR-040): the strict reader validates only the record ENVELOPE
// (schemaVersion, sequence, recordedAtMs, dedupKey charset, filename
// digest), never the event payloads' shape or the checkpoint STATE's shape —
// so a hostile or version-drifted payload/state can still make
// `machine.transition` or `machine.stateKey` throw (a matched ts-pattern arm
// derefs a missing field; `.exhaustive()` raises NonExhaustiveError on an
// unknown variant). The caller's strict `parseCheckpoint` is in the same
// untrusted class: the envelope gates validate only `data`'s BAGINESS (the
// key exists — `"data" in record` passes when the payload deserializes to
// `undefined`, `42`, `[1,2,3]` or `null`), never its shape, so a decoder
// that destructures/derefs BEFORE validating throws a raw `TypeError`
// ("Cannot destructure property 'state' of 'undefined'") on hostile-but-
// envelope-valid payloads. EVERY such throw — machine, decoder, or an
// unexpected decoder implementation failure after canonical grammar
// validation — plus every off-contract return value (non-string state key,
// hostile rejection message, hostile `Result`) is re-tagged
// `checkpoint-corrupt` naming the replay/scan step or `checkpoint.json`
// (`safeErrorMessage`/`safeDiagnosticRender` are total over arbitrary thrown
// values, FR-040): this module never returns a raw untyped error. The
// `resumeFileJob` shell additionally maps any residue through its own typed
// boundary, so nothing untyped ever crosses the port.
//
// Import discipline (INV-1): `node:path` only among node built-ins.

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

/**
 * Total mapper for every untrusted resume callback/decode seam. Unlike the
 * generic exception wrappers, this never uses `instanceof`, `String(thrown)`,
 * or an unguarded `.message` read: arbitrary JavaScript thrown values are
 * rendered only by `safeErrorMessage` and retain the seam's checkpoint/replay
 * context.
 */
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

/** Parse the machine's runtime return into the promised string key. Callback
 * invocation, machine-property access, state access, and hostile return-value
 * rendering all stay inside total guards. */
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

/** State keys are runtime callback output. Preserve valid string keys verbatim
 * for actionable agreement diagnostics; render off-contract values totally. */
const renderStateKey = (key: unknown): string =>
  typeof key === "string" ? key : safeDiagnosticRender(key);

/**
 * Pure inputs to the agreement proof, all acquired by the `resumeFileJob`
 * shell (`resume.ts`): the strictly-read event log, the raw checkpoint JSON
 * (or `null` when the file is absent), the machine the log is folded
 * through, the genesis (the empty-prefix state of the proof), and the
 * caller's strict checkpoint-data decoder. Nothing here touches the
 * filesystem.
 */
export interface ResumeProofArgs<S, E, C> {
  /** Run identity, carried on every typed error (`checkpoint-corrupt`
   * includes it as a field; the disagreement message names it too). */
  readonly runId: RunId;
  /** Run directory — used only to name the journal paths in diagnostics
   * (the shell's read occurred there already). */
  readonly directory: string;
  /** The strictly-read event log (`readFileEvents`, FR-009) — the
   * authoritative history the proof folds and compares against. */
  readonly events: readonly RecordedEvent<unknown>[];
  /** The raw checkpoint file contents exactly as read, or `null` when no
   * checkpoint.json exists (the benign crash-before-first-checkpoint
   * window — the log alone proves state). */
  readonly checkpointJson: RawCheckpointJson | null;
  /** The pure state machine the log is folded through — replay must
   * reconstruct the identical state the original run reached (FR-011).
   * The executor is NEVER consulted. */
  readonly machine: Machine<S, E, C>;
  /** The run's genesis data — the empty-prefix state of the proof (ADR-0077
   * step 7 includes the empty prefix = genesis as benign lag). */
  readonly genesis: { state: S; context: C };
  /**
   * The caller's strict decoder for the checkpoint's `data` payload
   * (`{ state, context }` — the envelope's schemaVersion gate is this
   * module's job; the payload shape is the caller's domain). Returns
   * `Err<string>` with a message that surfaces inside the typed
   * `checkpoint-corrupt` (naming `checkpoint.json`), so a decoder that
   * started rejecting a shape it used to accept fails resume loudly instead
   * of silently resuming from a mistyped state.
   *
   * The decoder is ALSO not trusted to be throw-free (FR-040): validation
   * must precede any destructuring/dereferencing, but a production decoder
   * that forgets that discipline throws a raw `TypeError` on
   * hostile-but-envelope-valid payloads (e.g. `data` deserialized from
   * `{"__undefined__":true}` is a REAL `undefined`; `data: 42`; `[1,2,3]`;
   * `null`). A THROW is caught here too — re-tagged `checkpoint-corrupt`
   * naming `checkpoint.json` and the decoder's error — never a raw untyped
   * error.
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
 * Split the kernel-owned ordinal off a checkpoint `data` payload: the caller's
 * `parseCheckpoint` decodes `{ state, context }` exactly as it always has,
 * and the ordinal is read by `parseCheckpointTransitions` (absent ⇒ genesis;
 * present ⇒ must be a non-negative safe integer). A non-object payload has no
 * ordinal to split: it goes to the caller's decoder unchanged, which refuses it.
 */
const splitCheckpointTransitions = (
  data: unknown,
): Result<{ readonly payload: unknown; readonly transitions: TransitionOrdinal }, string> => {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return ok({ payload: data, transitions: GENESIS_TRANSITIONS });
  }
  const transitions = parseCheckpointTransitions(data);
  if (!transitions.ok) return transitions;
  const payload = Object.fromEntries(Object.entries(data).filter(([key]) => key !== TRANSITIONS_FIELD));
  return ok({ payload, transitions: transitions.value });
};

/** Decode one checkpoint envelope through the canonical serializer grammar and
 * the caller-owned payload parser into the caller-parsed state and context and
 * the checkpoint's transition ordinal (genesis for a legacy checkpoint written
 * before the kernel persisted ordinals). Gate ordering and diagnostics are part
 * of the persistence contract: raw JSON → grammar → deserialize → envelope →
 * transition ordinal → payload. */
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
 * The transition ordinal a resumed run continues from: the number of events
 * the authoritative log holds. Every committed transition appended exactly
 * one event before its checkpoint, and an event is only ever dropped as a
 * duplicate of a key (hence an ordinal) already in the log, so every logged
 * key carries an ordinal below the log's length — continuing from it can
 * never re-derive a logged key, whatever the checkpoint lags by.
 */
const resumedTransitions = (
  runId: RunId,
  events: readonly RecordedEvent<unknown>[],
): Result<TransitionOrdinal, FrameworkError> => {
  const ordinal = parseTransitionOrdinal(events.length);
  return ordinal.ok
    ? ordinal
    : err(frameworkError.checkpointCorrupt(runId, `event log length: ${ordinal.error}`));
};

/**
 * The ADR-0077 agreement proof over already-acquired representations — see the
 * module header for the algorithm and the totality discipline. Always
 * returns a `Result`: `ok` with the PURE replay of the authoritative event
 * log whenever the run is resumable (the checkpoint is a projection that may
 * lag or be absent — the log is the source of the resumed state, FR-010),
 * stamped with the transition ordinal the resumed run continues from: the
 * log's length, never the possibly-lagging checkpoint's own ordinal;
 * `err` with a typed `FrameworkError` (`checkpoint-corrupt`: decode failure,
 * machine OR CALLER-DECODER throw, or disagreement — the message names the
 * file/step and reason, FR-009/FR-010). Never throws on its inputs, never
 * re-invokes the executor, never performs I/O (FR-011).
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

  // 1. Full replay through the PURE machine (FR-011): one fold of the log,
  //    never the executor. This is the state every resumable outcome returns.
  //
  //    GUARDED (FR-040): the strict reader validated only the record
  //    ENVELOPE — a codec-valid but hostile or version-drifted event
  //    payload can make `machine.transition` throw inside the fold (e.g.
  //    `TypeError: undefined is not iterable` iterating a missing field
  //    inside a matched ts-pattern arm; `P._` catch-alls absorb only unknown
  //    event TYPES, not malformed payloads). A raw throw would be an untyped
  //    error; ANY throw is re-tagged `checkpoint-corrupt` naming the replay
  //    step and the events directory.
  const replayResult = guardCheckpointCorrupt(
    runId,
    `${join(directory, EVENTS_DIR)}: machine.transition threw while replaying the event log (shared fold)`,
    () => replayEvents(events, machine, genesis),
  );
  if (!replayResult.ok) return replayResult;
  const replayed = replayResult.value;

  // 2. No checkpoint ⇒ resume from the replay: the benign
  //    crash-before-first-checkpoint window — the log alone proves state.
  if (checkpointJson === null) return ok(replayed);

  // 3. Decode the checkpoint envelope. The framework-owned parts are this
  //    module's gate (raw-JSON parse, complete canonical serializer-grammar
  //    validation, object shape, closed top-level field set, schemaVersion —
  //    fail-closed parity with the strict record codec); the domain payload
  //    `data` is the caller's strict `parseCheckpoint`. ANY failure is
  //    `checkpoint-corrupt` naming `checkpoint.json` (ADR-0080: "checkpoint
  //    decode failure").
  //
  //    GUARDED (FR-040): the caller's decoder is NOT trusted to be
  //    throw-free — the envelope gates validated only `data`'s BAGINESS
  //    (`"data" in record` passes when the payload is a deserialized
  //    `undefined` / `42` / `[1,2,3]` / `null`), never its shape, and a
  //    decoder that destructures/derefs before validating throws a raw
  //    `TypeError` on such payloads. The call runs inside the shared total
  //    guard — a throw becomes `checkpoint-corrupt` naming
  //    `checkpoint.json` and the decoder's own error, never a raw untyped
  //    rejection. The shared grammar gate runs before `deserializeValue`,
  //    so expected malformed-tag, pollution-key, duplicate Map/Set, and
  //    excessive-depth failures never rely on the permissive decoder
  //    throwing.
  const checkpointPath = join(directory, CHECKPOINT_FILE);
  const checkpointDataResult = decodeCheckpointData({
    runId,
    checkpointPath,
    checkpointJson,
    parseCheckpoint,
  });
  if (!checkpointDataResult.ok) return checkpointDataResult;
  const checkpointData = checkpointDataResult.value;

  // 3b. Ordinal bound: a checkpoint is written only after its transition's
  //     event was appended (FR-005) and the projection is acquired before the
  //     log, so a recorded ordinal can never exceed the log's length — one
  //     that does claims transitions the log never recorded ⇒ corruption.
  //     (Ordinal ↔ prefix EQUALITY is deliberately not demanded: an executor
  //     that re-derives a different event after a crash between append and
  //     checkpoint leaves an extra record, so the log may run ahead of the
  //     ordinal by more than the benign one-transition lag. A legacy
  //     checkpoint records no ordinal; it reads as genesis, which no log is
  //     behind, so it is bounded by the state proof alone.)
  if (checkpointData.transitions > events.length) {
    return err(
      frameworkError.checkpointCorrupt(
        runId,
        `${checkpointPath}: checkpoint records ${checkpointData.transitions} committed transitions but the event log holds ${events.length} (run ${runId}): a checkpoint is never ahead of its log (FR-005)`,
      ),
    );
  }

  // 4. Agreement (ADR-0077 step 6): the checkpoint equals the FULL replay ⇒
  //    resume from `replayed`. Context is deliberately not compared — the
  //    log alone determines the resumed state (FR-010).
  //
  //    GUARDED (FR-040): each `stateKey` call runs inside its own guarded
  //    region so diagnostics identify replayed vs checkpoint state. The
  //    decoded checkpoint STATE is hostile/version-drifted
  //    input — the envelope gates above validated its JSON shape, never its
  //    machine semantics — and `machine.stateKey` can throw on it (an
  //    `.exhaustive()` match raises NonExhaustiveError on an unknown
  //    variant; a matched `failed` arm derefs `p.error.kind` on a missing
  //    field). ANY throw becomes `checkpoint-corrupt` naming
  //    `checkpoint.json` — never a raw untyped error.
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

  // 5. Single-pass strict-prefix scan (ADR-0077 step 7): fold the log while
  //    comparing each intermediate state key to the checkpoint key. The
  //    empty prefix (genesis) is the state before any event; the FULL replay
  //    (the last transition's result) was already decided by step 4, so the
  //    scan covers exactly the strict prefixes. One O(n) pass, tested once
  //    per transition — never Loom's O(n²) re-replay. The first match wins:
  //    the resumed state is ALWAYS `replayed`, which step 1 already computed.
  //    A checkpoint matching any strict prefix is a state the run genuinely
  //    occupied — the kernel's append-before-checkpoint window (FR-005) —
  //    so accepting it recovers the lagging projection without ever masking
  //    corruption.
  //
  //    GUARDED (FR-040): every call in the scan (the genesis `stateKey`
  //    compare and each per-step `transition` + `stateKey`) runs inside its
  //    own guarded region. Any throw is re-tagged `checkpoint-corrupt`
  //    naming the scan step + event index + runId and the machine's own
  //    error — the full-replay guard in step 1 would catch the same throw
  //    for a deterministic machine, but the scan deserves its own guard so
  //    the message can name the exact step. The transition+unwrap is the
  //    SHARED fold step (`foldStep`, state-machine/replay.ts) — the exact
  //    step `replayEvents` uses, so the scan's fold and the full replay's
  //    fold are one implementation and cannot drift (and the `as E` cast
  //    lives in that one file, never here).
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
  for (let i = 0; i < events.length - 1; i++) {
    const stepped = guardCheckpointCorrupt(
      runId,
      `${join(directory, EVENTS_DIR)}: machine.transition/fold threw at prefix-scan step ${i} (event index ${i}) of run ${runId} while comparing checkpoint ${renderStateKey(checkpointKey)} against the replay`,
      () => foldStep(current, events[i], machine),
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

  // 6. The checkpoint disagrees with EVERY state the log provably passed
  //    through ⇒ corruption (FR-010). The message names both keys — precise
  //    enough to diagnose the disagreement — plus the runId (which also
  //    rides on the error's fields).
  return err(
    frameworkError.checkpointCorrupt(
      runId,
      `checkpoint ${renderStateKey(checkpointKey)} vs replay ${renderStateKey(replayedKey)} (run ${runId}, ${directory}): the checkpoint matches no strict prefix of the event log — the one benign divergence is a lagging checkpoint equal to the replay of a strict prefix (kernel append-before-checkpoint window); any other mismatch is corruption (FR-010)`,
    ),
  );
};
