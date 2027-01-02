/**
 * CLI-backed `LlmClient` adapter (`LLM_PROVIDER=cli`), supporting `claude -p`,
 * `agy -p`, and `pi -p` for single-shot structured output with ordered fallback.
 *
 * Phase 1 supports `sendStructured` only; `sendWithTools` fails closed.
 */

import {
  err,
  ok,
  parseFinalAnswer,
  probeErrorCode,
  safeErrorMessage,
  schemaConstructionError,
  setLlmResponseAttributes,
  setLlmUsageAttributes,
  usageOfError,
  validateFinalAnswer,
  validateThinking,
  withErrorUsage,
  withLlmSpan,
  zodToWrittenSchema,
} from "@fuguejs/framework";
import type {
  FrameworkError,
  GenAiProvider,
  LlmClient,
  LlmRequest,
  LlmResponse,
  Result,
  SendWithToolsRequest,
  TokenUsage,
} from "@fuguejs/framework";
import { match } from "ts-pattern";
import { buildAgyLaunchPlan, parseAgyOutcome } from "../domain/cli-llm-agy.js";
import { buildClaudeLaunchPlan, parseClaudeOutcome } from "../domain/cli-llm-claude.js";
import {
  MAX_CLI_LLM_TIMEOUT_MS,
  MIN_CLI_LLM_TIMEOUT_MS,
  type CliLlmConfig,
} from "../domain/cli-llm-config.js";
import {
  classifyAttemptFailure,
  mergeUsage,
  summarizeExhaustedChain,
  type ClassifiedCliFailure,
  type ExhaustedAttempt,
} from "../domain/cli-llm-errors.js";
import type {
  CliAttemptOutcome,
  CliBackendPlanInput,
  CliExitedOutcome,
  CliLaunchPlan,
} from "../domain/cli-llm-parse.js";
import { buildPiLaunchPlan, parsePiOutcome } from "../domain/cli-llm-pi.js";
import {
  buildAttemptChain,
  formatCliLlmTarget,
  parseCliLlmTarget,
  type CliLlmTarget,
} from "../domain/cli-llm-target.js";
import {
  createDefaultCliRunnerDeps,
  runCliLaunchPlan,
  withEphemeralRunDir,
  type CliRunnerDeps,
} from "./cli-llm-runner.js";

export interface CliLlmClientOpts {
  readonly config: CliLlmConfig;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly deps?: CliRunnerDeps | undefined;
}

const assertValidTimeoutMs = (timeoutMs: number): void => {
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < MIN_CLI_LLM_TIMEOUT_MS ||
    timeoutMs > MAX_CLI_LLM_TIMEOUT_MS
  ) {
    throw new RangeError(
      `CLI_LLM_TIMEOUT_MS must be an integer in [${MIN_CLI_LLM_TIMEOUT_MS}, ${MAX_CLI_LLM_TIMEOUT_MS}], got ${timeoutMs}`,
    );
  }
};

const buildTargetPlan = (
  target: CliLlmTarget,
  input: CliBackendPlanInput,
): Result<CliLaunchPlan, string> =>
  match(target)
    .with({ backend: "claude" }, (t) => ok(buildClaudeLaunchPlan(t, input)))
    .with({ backend: "agy" }, (t) => buildAgyLaunchPlan(t, input))
    .with({ backend: "pi" }, (t) => ok(buildPiLaunchPlan(t, input)))
    .exhaustive();

const parseTargetOutcome = (
  target: CliLlmTarget,
  proc: CliExitedOutcome,
): CliAttemptOutcome =>
  match(target)
    .with({ backend: "claude" }, () => parseClaudeOutcome(proc))
    .with({ backend: "agy" }, () => parseAgyOutcome(proc))
    .with({ backend: "pi" }, () => parsePiOutcome(proc))
    .exhaustive();

interface UsageState {
  readonly known: TokenUsage | undefined;
  readonly unknownSpawned: boolean;
}

type SingleAttemptResult<O> =
  | { readonly kind: "resolved"; readonly result: Result<LlmResponse<O>, FrameworkError> }
  | { readonly kind: "fallback"; readonly attempt: ExhaustedAttempt };

const classifiedToResult = <O>(
  classified: ClassifiedCliFailure,
  targetLabel: string,
  prior: UsageState,
  spawned: boolean,
): SingleAttemptResult<O> => {
  if (classified.fallbackEligible) {
    return {
      kind: "fallback",
      attempt: { targetLabel, error: classified.error, spawned },
    };
  }
  const attemptUsage = usageOfError(classified.error);
  const unknown = prior.unknownSpawned || (spawned && attemptUsage === undefined);
  const terminalUsage = unknown ? undefined : mergeUsage(prior.known, attemptUsage);
  return {
    kind: "resolved",
    result: err(withErrorUsage(classified.error, terminalUsage)),
  };
};

const finalizeAnswerResult = <O>(
  parsed: Result<LlmResponse<O>, FrameworkError>,
  prior: UsageState,
  outcomeUsage: TokenUsage | undefined,
): SingleAttemptResult<O> => {
  if (parsed.ok) return { kind: "resolved", result: parsed };
  const unknown = prior.unknownSpawned || outcomeUsage === undefined;
  return {
    kind: "resolved",
    result: err(
      unknown
        ? withErrorUsage(parsed.error, undefined)
        : parsed.error,
    ),
  };
};

const resolveAttemptOutcome = <O>(
  outcome: CliAttemptOutcome,
  req: LlmRequest<O>,
  targetLabel: string,
  prior: UsageState,
): SingleAttemptResult<O> => {
  const totalKnown = mergeUsage(prior.known, outcome.usage);
  if (outcome.usage !== undefined) setLlmUsageAttributes(outcome.usage);
  if (outcome.kind === "structured-answer") {
    setLlmResponseAttributes({ model: targetLabel });
    const validated = validateFinalAnswer(
      outcome.value,
      outcome.rawText,
      { nodeId: req.nodeId, schema: req.schema },
      totalKnown,
      outcome.thinking,
    );
    return finalizeAnswerResult(validated, prior, outcome.usage);
  }
  if (outcome.kind === "text-answer") {
    setLlmResponseAttributes({ model: targetLabel });
    const parsed = parseFinalAnswer(
      outcome.text,
      { nodeId: req.nodeId, schema: req.schema },
      totalKnown,
      outcome.thinking,
    );
    return finalizeAnswerResult(parsed, prior, outcome.usage);
  }
  const classified = classifyAttemptFailure(outcome, req.nodeId, targetLabel);
  return classifiedToResult(classified, targetLabel, prior, true);
};

interface AttemptEnv {
  readonly config: CliLlmConfig;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly deps: CliRunnerDeps;
  readonly jsonSchema: Record<string, unknown>;
}

const runAttemptInDir = async <O>(
  target: CliLlmTarget,
  targetLabel: string,
  req: LlmRequest<O>,
  attemptEnv: AttemptEnv,
  prior: UsageState,
  runDir: string,
): Promise<SingleAttemptResult<O>> => {
  const planRes = buildTargetPlan(target, {
    system: req.system,
    user: req.user,
    jsonSchema: attemptEnv.jsonSchema,
    runDir,
    env: attemptEnv.env,
    thinking: req.thinking,
  });
  if (!planRes.ok) {
    const error: FrameworkError = {
      kind: "node-crash",
      retriability: "non-retriable",
      nodeId: req.nodeId,
      message: `[${targetLabel}] ${planRes.error}`,
    };
    return { kind: "fallback", attempt: { targetLabel, error, spawned: false } };
  }
  const proc = await runCliLaunchPlan(
    planRes.value,
    { runDir, timeoutMs: attemptEnv.config.timeoutMs, signal: req.signal },
    attemptEnv.deps,
  );
  if (proc.kind !== "exited") {
    const classified = classifyAttemptFailure(proc, req.nodeId, targetLabel);
    const spawned = proc.kind !== "spawn-error";
    return classifiedToResult(classified, targetLabel, prior, spawned);
  }
  return resolveAttemptOutcome(parseTargetOutcome(target, proc), req, targetLabel, prior);
};

const executeTargetAttempt = async <O>(
  target: CliLlmTarget,
  req: LlmRequest<O>,
  attemptEnv: AttemptEnv,
  prior: UsageState,
): Promise<SingleAttemptResult<O>> => {
  const targetLabel = formatCliLlmTarget(target);
  return withLlmSpan(
    req.tracer,
    { provider: `cli.${target.backend}`, model: targetLabel, operation: "chat" },
    async (): Promise<SingleAttemptResult<O>> => {
      try {
        return await withEphemeralRunDir(
          attemptEnv.deps.fs,
          (runDir) => runAttemptInDir(target, targetLabel, req, attemptEnv, prior, runDir),
          attemptEnv.deps.tmpDirPrefix,
        );
      } catch (error) {
        const probed = probeErrorCode(error);
        const classified = classifyAttemptFailure(
          {
            kind: "spawn-error",
            ...(probed.kind === "code" ? { code: probed.code } : {}),
            message: safeErrorMessage(error),
          },
          req.nodeId,
          targetLabel,
        );
        return classifiedToResult(classified, targetLabel, prior, false);
      }
    },
  );
};

interface PreflightOk {
  readonly jsonSchema: Record<string, unknown>;
  readonly chain: readonly [CliLlmTarget, ...CliLlmTarget[]];
}

const preflightStructured = <O>(
  req: LlmRequest<O>,
  config: CliLlmConfig,
): Result<PreflightOk, FrameworkError> => {
  if (req.signal?.aborted) return err({ kind: "aborted", reason: "signal" });
  if (req.system.includes("\0")) {
    return err({
      kind: "validation",
      nodeId: req.nodeId,
      message: "CLI LLM system prompt must not contain NUL bytes",
    });
  }
  if (req.temperature !== undefined) {
    return err({
      kind: "validation",
      nodeId: req.nodeId,
      message: "CLI LLM provider does not support temperature",
    });
  }
  const thinkingErr = validateThinking(req.thinking, req.nodeId);
  if (thinkingErr !== null) return thinkingErr;

  let jsonSchema: Record<string, unknown>;
  try {
    jsonSchema = zodToWrittenSchema(req.schema);
  } catch (error) {
    return schemaConstructionError(error, req.nodeId);
  }

  const targetRes = parseCliLlmTarget(req.model, config.defaultBackend);
  if (!targetRes.ok) {
    return err({
      kind: "validation",
      nodeId: req.nodeId,
      message: `Invalid CLI LLM model '${req.model}': ${targetRes.error}`,
    });
  }
  return ok({ jsonSchema, chain: buildAttemptChain(targetRes.value, config.fallback) });
};

const runFallbackChain = async <O>(
  req: LlmRequest<O>,
  chain: readonly [CliLlmTarget, ...CliLlmTarget[]],
  attemptEnv: AttemptEnv,
): Promise<Result<LlmResponse<O>, FrameworkError>> => {
  let state: UsageState = { known: undefined, unknownSpawned: false };
  const failed: ExhaustedAttempt[] = [];

  for (const target of chain) {
    if (req.signal?.aborted) {
      const usage = state.unknownSpawned ? undefined : state.known;
      return err({
        kind: "aborted",
        reason: "signal",
        ...(usage === undefined ? {} : { usage }),
      });
    }
    const outcome = await executeTargetAttempt(target, req, attemptEnv, state);
    if (outcome.kind === "resolved") return outcome.result;
    const attemptUsage = usageOfError(outcome.attempt.error);
    state = {
      known: mergeUsage(state.known, attemptUsage),
      unknownSpawned:
        state.unknownSpawned || (outcome.attempt.spawned !== false && attemptUsage === undefined),
    };
    failed.push(outcome.attempt);
  }

  const [first, ...rest] = failed;
  if (first === undefined) {
    return err({
      kind: "node-crash",
      retriability: "non-retriable",
      nodeId: req.nodeId,
      message: "CLI LLM attempt chain completed with no recorded attempt",
    });
  }
  return err(summarizeExhaustedChain([first, ...rest], req.nodeId));
};

/** Create an `LlmClient` backed by local `claude`, `agy`, and `pi` CLI binaries. */
export const createCliLlmClient = (opts: CliLlmClientOpts): LlmClient => {
  assertValidTimeoutMs(opts.config.timeoutMs);
  const provider: GenAiProvider = "cli";
  const env = opts.env ?? process.env;
  const deps = opts.deps ?? createDefaultCliRunnerDeps();

  return {
    provider,
    sendStructured: async <O>(
      req: LlmRequest<O>,
    ): Promise<Result<LlmResponse<O>, FrameworkError>> => {
      const preflight = preflightStructured(req, opts.config);
      if (!preflight.ok) return preflight;
      return runFallbackChain(req, preflight.value.chain, {
        config: opts.config,
        env,
        deps,
        jsonSchema: preflight.value.jsonSchema,
      });
    },
    sendWithTools: async <O>(
      req: SendWithToolsRequest<O>,
    ): Promise<Result<LlmResponse<O>, FrameworkError>> =>
      err({
        kind: "node-crash",
        retriability: "non-retriable",
        nodeId: req.nodeId,
        message:
          "LLM_PROVIDER='cli' supports sendStructured only in Phase 1; sendWithTools is not supported",
      }),
  };
};
