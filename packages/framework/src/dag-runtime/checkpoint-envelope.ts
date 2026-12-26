// What a readable DAG checkpoint is: its phase, its transition ordinal and its
// context. Pure. The host's resume and `fugue diff` both parse here, so the CLI
// reads no run as sound that a resume would refuse (ADR-0120).

import { parseCheckpointTransitions } from "../state-machine/transition-ordinal.js";
import type { KernelCheckpoint } from "../state-machine/types.js";
import { isNonRetriable, PersistedFrameworkErrorSchema } from "../types/errors.js";
import { type NodeId, tryNodeId } from "../types/ids.js";
import { asNonEmptyString } from "../types/non-empty-string.js";
import { type Result, ok, err } from "../types/result.js";
import { parsePersistedDagContext, type PersistedDagContext } from "./persistence.js";
import { isDagPhaseKind, type DagPhase, type HumanGatePayload } from "./types.js";

type UnknownRecord = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type DagPhaseParserMap = {
  readonly [Kind in DagPhase["kind"]]: (
    state: UnknownRecord,
  ) => Extract<DagPhase, { readonly kind: Kind }> | null;
};

const nonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const positiveInteger = (value: unknown): value is number =>
  nonNegativeInteger(value) && value > 0;

const parseNodeId = (value: unknown): NodeId | null => {
  if (typeof value !== "string") return null;
  const parsed = tryNodeId(value);
  return parsed.ok ? parsed.value : null;
};

const parseHumanGatePayload = (
  state: UnknownRecord,
): HumanGatePayload | null => {
  const nodeId = parseNodeId(state.nodeId);
  if (
    nodeId === null ||
    !Object.hasOwn(state, "output") ||
    typeof state.prompt !== "string" ||
    !Array.isArray(state.pendingReviews) ||
    !nonNegativeInteger(state.wave)
  ) {
    return null;
  }
  const prompt = asNonEmptyString(state.prompt);
  if (prompt === undefined) return null;
  const pendingReviews: NodeId[] = [];
  for (const rawNodeId of state.pendingReviews) {
    const parsed = parseNodeId(rawNodeId);
    if (parsed === null) return null;
    pendingReviews.push(parsed);
  }
  return {
    nodeId,
    output: state.output,
    prompt,
    pendingReviews,
    wave: state.wave,
  };
};

/** One wire parser per `DagPhase` variant; a new phase without one fails typecheck. */
const DAG_PHASE_PARSERS = {
  pending: () => ({ kind: "pending" }),
  running: (state) =>
    nonNegativeInteger(state.wave) ? { kind: "running", wave: state.wave } : null,
  "awaiting-human": (state) => {
    const payload = parseHumanGatePayload(state);
    return payload === null ? null : { kind: "awaiting-human", ...payload };
  },
  suspended: (state) => {
    const payload = parseHumanGatePayload(state);
    return payload === null ? null : { kind: "suspended", ...payload };
  },
  retrying: (state) => {
    const nodeId = parseNodeId(state.nodeId);
    return nodeId !== null &&
      nonNegativeInteger(state.wave) &&
      positiveInteger(state.attempt) &&
      nonNegativeInteger(state.nextDelayMs)
      ? {
          kind: "retrying",
          wave: state.wave,
          nodeId,
          attempt: state.attempt,
          nextDelayMs: state.nextDelayMs,
        }
      : null;
  },
  "retrying-hook": (state) => {
    const payload = parseHumanGatePayload(state);
    return payload !== null && positiveInteger(state.attempt) && nonNegativeInteger(state.nextDelayMs)
      ? {
          kind: "retrying-hook",
          ...payload,
          attempt: state.attempt,
          nextDelayMs: state.nextDelayMs,
        }
      : null;
  },
  // The framework park seam (LC-3, AD-13).
  parked: (state) => {
    const nodeId = parseNodeId(state.nodeId);
    const error = PersistedFrameworkErrorSchema.safeParse(state.error);
    return nodeId !== null && nonNegativeInteger(state.wave) && error.success && isNonRetriable(error.data)
      ? { kind: "parked", wave: state.wave, nodeId, error: error.data }
      : null;
  },
  succeeded: (state) =>
    Object.hasOwn(state, "output") ? { kind: "succeeded", output: state.output } : null,
  failed: (state) => {
    const error = PersistedFrameworkErrorSchema.safeParse(state.error);
    return error.success ? { kind: "failed", error: error.data } : null;
  },
} satisfies DagPhaseParserMap;

const parseDagPhase = (value: unknown): DagPhase | null => {
  if (!isRecord(value) || !isDagPhaseKind(value.kind)) return null;
  return DAG_PHASE_PARSERS[value.kind](value);
};

/** The part of a checkpoint that is not valid. Names no stored value: a checkpoint holds the run's data. */
export type CorruptCheckpointPart = "envelope" | "state" | "transitions" | "context";

/** Parse a stored DAG checkpoint. A missing transition ordinal reads as genesis; an invalid one is corrupt. */
export const parseDagCheckpoint = (
  value: unknown,
): Result<KernelCheckpoint<DagPhase, PersistedDagContext>, CorruptCheckpointPart> => {
  if (!isRecord(value)) return err("envelope");
  const state = parseDagPhase(value.state);
  if (state === null) return err("state");
  const transitions = parseCheckpointTransitions(value);
  if (!transitions.ok) return err("transitions");
  const context = parsePersistedDagContext(value.context);
  return context.ok ? ok({ state, context: context.value, transitions: transitions.value }) : err("context");
};
