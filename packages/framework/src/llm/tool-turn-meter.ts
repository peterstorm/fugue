// Per-turn budget/settlement port for a tool-use loop. The loop owns the
// provider call sequence; a run-scoped host decorator supplies this port on
// the NodeContext it hands to the client, so each completed turn is admitted
// and settled before the next begins. Kept out of the public LlmClient request
// shape: it is an environment capability of the call, not part of the prompt.

import type { FrameworkError } from "../types/errors.js";
import type { NodeContext } from "../types/node.js";
import type { Result } from "../types/result.js";
import type { TokenUsage } from "../types/token-usage.js";

/** What one turn consumed and how its provider call ended. */
export interface ToolLoopTurnOutcome {
  /** Absent when the provider could not report usage; settled fail-closed. */
  readonly usage: TokenUsage | undefined;
  readonly outcome: "success" | FrameworkError["kind"];
}

/** One tool loop's budget/settlement seam: turn 0 uses the outer admission. */
export interface ToolLoopTurnMeter {
  /** Gate a turn before its provider call. Turn 0 is already admitted by the caller. */
  readonly admit: (turn: number) => Promise<Result<void, FrameworkError>>;
  /** Settle a completed or failed turn and release its reservation. */
  readonly settle: (
    turn: number,
    outcome: ToolLoopTurnOutcome,
  ) => Promise<Result<void, FrameworkError>>;
}

const TURN_METER: unique symbol = Symbol("fugue.toolLoopTurnMeter");

const isToolLoopTurnMeter = (value: unknown): value is ToolLoopTurnMeter => {
  if (typeof value !== "object" || value === null) return false;
  const record = value as { readonly admit?: unknown; readonly settle?: unknown };
  return typeof record.admit === "function" && typeof record.settle === "function";
};

/**
 * Attach a turn meter to a context without changing its prototype or other
 * properties. `asToolContext` copies descriptors, so tools cannot read it by
 * name, and an ordinary object spread does not forward it past this seam.
 */
export const withToolLoopTurnMeter = (
  ctx: NodeContext,
  meter: ToolLoopTurnMeter,
): NodeContext => {
  const fields = Object.getOwnPropertyDescriptors(ctx);
  return Object.create(Object.getPrototypeOf(ctx), {
    ...fields,
    [TURN_METER]: { value: meter, enumerable: false, configurable: false, writable: false },
  }) as NodeContext;
};

/** Read the turn meter from a context, guarding hostile proxies. */
export const toolLoopTurnMeterOf = (ctx: NodeContext): ToolLoopTurnMeter | undefined => {
  try {
    const meter: unknown = Reflect.get(ctx, TURN_METER);
    return isToolLoopTurnMeter(meter) ? meter : undefined;
    // unread-failure: a context that cannot be inspected carries no turn meter
  } catch {
    return undefined;
  }
};
