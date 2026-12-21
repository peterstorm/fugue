import type { z } from "zod";
import type { NodeDef } from "../types/node.js";
import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import { ok } from "../types/result.js";
import { nodeId } from "../types/ids.js";
import type { NodeId } from "../types/ids.js";
import { emit } from "../dag-runtime/emit.js";
import { safeErrorMessage } from "../types/safe-error.js";

/** Guardrail diagnostics are secondary to the modeled Result seam. */
const reportWithoutThrowing = (
  logger: { error: (message: string) => void },
  message: string,
): void => {
  try {
    logger.error(message);
  } catch {
    // The GuardrailResult remains authoritative when diagnostics fail.
  }
};

export interface GuardrailCheck {
  readonly dimension: string;
  readonly passed: boolean;
  readonly detail: string;
}

/**
 * - `skipped`: upstream produced no data; no validation was performed.
 * - `validated`: validation ran; `passed` indicates the outcome.
 * - `failed`: the validator threw; no `value` is exposed.
 */
export type GuardrailResult<T> = GuardrailSkipped | GuardrailValidated<T> | GuardrailFailed;

export interface GuardrailSkipped {
  readonly kind: "skipped";
  readonly value: undefined;
  readonly passed: true;
  readonly warnings: readonly string[];
  readonly checks: readonly GuardrailCheck[];
}

export interface GuardrailValidated<T> {
  readonly kind: "validated";
  /** The validated value, passed through. */
  readonly value: T;
  readonly passed: boolean;
  readonly warnings: readonly string[];
  readonly checks: readonly GuardrailCheck[];
}

/** `validate` threw. Omits `value` so reading it on the error path is a compile error. */
export interface GuardrailFailed {
  readonly kind: "failed";
  readonly passed: false;
  readonly error: string;
  readonly warnings: readonly string[];
  readonly checks: readonly GuardrailCheck[];
}

export interface GuardrailNodeConfig<I, T> {
  readonly id: string;
  readonly inputSchema: z.ZodType<I>;
  readonly outputSchema: z.ZodType<GuardrailResult<T>>;
  /** Pure validation of the assembled input; no I/O. */
  readonly validate: (input: I) => GuardrailResult<T>;
}

/**
 * A guardrail node: runs a pure validator over upstream outputs and always
 * returns `Ok<GuardrailResult<T>>` so the DAG can continue. The executor marks
 * the span ERROR when `passed === false`.
 */
export const createGuardrailNode = <I, T>(
  config: GuardrailNodeConfig<I, T>,
): NodeDef<I, GuardrailResult<T>, FrameworkError, readonly []> & { readonly id: NodeId } => {
  const id = nodeId(config.id);
  return {
    id,
    kind: "guardrail",
    inputSchema: config.inputSchema,
    outputSchema: config.outputSchema,
    requires: [] as const,
    sideEffects: { kind: "none" },
    confidence: { mode: "none" },
    run: async (input, ctx): Promise<Result<GuardrailResult<T>, FrameworkError>> => {
      let result: GuardrailResult<T>;
      try {
        result = config.validate(input);
      } catch (e) {
        const msg = safeErrorMessage(e);
        reportWithoutThrowing(ctx.logger, `[guardrail:${config.id}] validate() threw: ${msg}`);
        result = {
          kind: "failed",
          passed: false,
          error: msg,
          warnings: [`Guardrail validation threw an error: ${msg}`],
          checks: [{ dimension: "internal-error", passed: false, detail: msg }],
        };
      }

      // Best-effort telemetry; it cannot replace the already-decided result.
      if (!result.passed) {
        try {
          emit(ctx, {
            type: "sub-span",
            runId: ctx.runId,
            dagId: ctx.dagId,
            nodeId: id,
            parentSpanId: config.id,
            kind: "GUARDRAIL",
            timestamp: ctx.eventTimestamp?.() ?? new Date(),
            duration: 0,
            attributes: {
              "guardrail.passed": result.passed,
              "guardrail.checks_total": result.checks.length,
              "guardrail.checks_passed": result.checks.filter((c) => c.passed).length,
              "guardrail.warnings": JSON.stringify(result.warnings),
            },
          });
        } catch (diagnosticError) {
          reportWithoutThrowing(
            ctx.logger,
            `[guardrail:${config.id}] failure telemetry threw: ${safeErrorMessage(diagnosticError)}`,
          );
        }
      }

      return ok(result);
    },
  };
};
