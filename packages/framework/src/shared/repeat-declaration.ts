// What an effect must declare about running twice (ADR-0118), checked at runtime
// for a node and for a tool that a model calls.

import type { SideEffectKind } from "../types/side-effects.js";

/** Whether a call of this kind changes something outside, or may. */
export const isEffect = (kind: unknown): kind is Extract<SideEffectKind, "writes" | "external-call"> =>
  kind === "writes" || kind === "external-call";

/** A reason is text that says something. */
export const isReason = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

export const declaresNoRepeat = ({ idempotencyKey, safeToRepeat }: Readonly<Record<string, unknown>>): boolean =>
  idempotencyKey === undefined && safeToRepeat === undefined;

/** What is wrong with what a profile says about a repeat, or `undefined`. */
export const repeatProblem = (sideEffects: Readonly<Record<string, unknown>>): string | undefined => {
  const { kind, idempotencyKey, safeToRepeat } = sideEffects;
  if (!isEffect(kind)) {
    return declaresNoRepeat(sideEffects)
      ? undefined
      : `declares '${String(kind)}', which changes nothing outside, with an idempotencyKey or safeToRepeat. ` +
          `If it does act, its kind is "writes" or "external-call"`;
  }
  if (declaresNoRepeat(sideEffects)) {
    return (
      `declares '${kind}' but not what happens when it runs twice, and a retry or resume can do that. ` +
      `Add to sideEffects either idempotencyKey: (input) => string, and pass ctx.idempotencyKey to the system that ` +
      `deduplicates, or safeToRepeat: "<why a repeat is harmless>"`
    );
  }
  if (idempotencyKey !== undefined && safeToRepeat !== undefined) {
    return "declares both idempotencyKey and safeToRepeat; keep one";
  }
  if (idempotencyKey !== undefined && typeof idempotencyKey !== "function") {
    return "sideEffects.idempotencyKey must be a function of the input";
  }
  return safeToRepeat === undefined || isReason(safeToRepeat)
    ? undefined
    : "sideEffects.safeToRepeat must say why a repeat is harmless";
};
