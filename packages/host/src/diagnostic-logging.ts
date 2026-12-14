/**
 * Shell binding of the host diagnostic rule: `domain/diagnostic-logging.ts`
 * owns the behaviour and performs no I/O; this supplies stderr as the
 * independent fallback channel, which is I/O and so belongs out here.
 *
 * It also pairs a run's framework-error disclosure with its operator line
 * (#59), so every surface that answers a failed run redacts and logs alike.
 *
 * It sits at the package root, beside `ports.ts`, because the modules that use
 * it span every layer: adapters, HTTP, the supervisor, the HITL subsystem and
 * `host.ts` (not the sync loop or the process-lifecycle shell, whose import
 * boundaries do not admit it). Nothing in it belongs to one of them (#96). Its
 * lint boundary keeps it a leaf over the domain and the framework, and the rule
 * in `.claude/linter/rules/host-diagnostic-fallback-single-binding.json` keeps
 * it the only shell module that binds the domain rule.
 */

import type { DagId, FrameworkError, RunId } from "@fuguejs/framework";
import { discloseFrameworkError, type FrameworkErrorDisclosure } from "./domain/framework-error-http.js";
import { logWithoutThrowingTo, type DiagnosticLogger } from "./domain/diagnostic-logging.js";

export type { DiagnosticLogger } from "./domain/diagnostic-logging.js";

/** The channel this binding owns: the process's stderr, independent of the configured logger. */
const writeToStderr = (diagnostic: string): unknown => process.stderr.write(diagnostic);

/** Emit a host diagnostic without allowing logger failure to replace the modeled outcome. */
export const logWithoutThrowing = (
  logger: DiagnosticLogger | undefined,
  level: "info" | "warn" | "error",
  message: string,
  data: Record<string, unknown>,
): void => logWithoutThrowingTo(logger, level, message, data, writeToStderr);

/**
 * Disclose a run's framework error (`discloseFrameworkError`, #59) and, when
 * the caller reads only the generic server-fault line, log the formatted
 * detail with the run's ids, so an operator finds it from the run id the
 * caller reports. A settled answer is the caller's to read and is not logged.
 * The one place the redact-and-log pairing lives: the sync run response and a
 * failed run's settlement both answer through it, each under its own message.
 */
export const discloseAndLogFrameworkError = (
  logger: DiagnosticLogger | undefined,
  message: string,
  run: { readonly dagId: DagId; readonly runId: RunId },
  error: FrameworkError,
): FrameworkErrorDisclosure => {
  const disclosure = discloseFrameworkError(error);
  if (disclosure.kind === "server-fault") {
    logWithoutThrowing(logger, "error", message, { dagId: run.dagId, runId: run.runId, kind: error.kind, detail: disclosure.detail });
  }
  return disclosure;
};
