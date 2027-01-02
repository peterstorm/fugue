import path from "node:path";
import { existsSync } from "node:fs";
import {
  AnthropicLlmClient,
  OpenAILlmClient,
  llmModelId,
  nonEmptyString,
  safeErrorMessage,
} from "@fuguejs/framework";
import type { FrameworkLogger, LlmClient, LlmPricingModel, QueueBackend, TracingResource } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { CliLlmConfig } from "./domain/cli-llm-config.js";
import type { HostConfig } from "./domain/config.js";
import type { HostError } from "./domain/host-error.js";
import { redisCredentialWarning } from "./domain/redis-credential-posture.js";
import { jsonLogLine } from "./json-log-line.js";
import type { LogPort } from "./ports.js";
import type { ProcessSignalPort } from "./lifecycle/signals.js";
import type { TenantId } from "./domain/tenant.js";
import { closeHitlQueueBackend } from "./hitl/queue-backend.js";
import { readRedisTarget } from "./adapters/redis-connectivity.js";
import { createCliLlmClient } from "./adapters/cli-llm-client.js";
import { createNoneLlmClient, createStubLlmClient } from "./adapters/stub-llm-client.js";
import { startObservability, type ObservabilityRuntime, type ObservabilitySeams } from "./adapters/observability.js";

/** The files Bun loads from the working directory before a script runs. */
export const AUTO_LOADED_ENV_FILES = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
  ".env.production",
  ".env.production.local",
  ".env.test",
  ".env.test.local",
] as const;

/**
 * Bun reads `.env*` from the caller's working directory before the host's own
 * configuration is parsed, so a caller's unrelated `.env` can silently supply
 * host secrets and settings (#238). Entrypoints refuse to boot when one is
 * present and neither `--no-env-file` nor an explicit `--env-file` was given
 * (`fugue-host`'s shebang passes `--no-env-file`).
 */
export const envFileGuardFailure = (
  cwd: string = process.cwd(),
  execArgv: readonly string[] = process.execArgv,
  exists: (file: string) => boolean = existsSync,
): string | undefined => {
  if (execArgv.some((arg) => arg === "--no-env-file" || arg.startsWith("--env-file"))) return undefined;
  const found = AUTO_LOADED_ENV_FILES.filter((name) => exists(path.join(cwd, name)));
  return found.length === 0
    ? undefined
    : `Refusing to start: Bun auto-loads ${found.join(", ")} from ${cwd}. Pass --env-file <file> to load one explicitly, or --no-env-file (fugue-host passes it), or move the file out of the working directory.`;
};

export interface JsonLogSink {
  readonly info: (line: string) => void;
  readonly warn: (line: string) => void;
  readonly error: (line: string) => void;
}

const consoleSink: JsonLogSink = {
  info: (line) => console.info(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

const renderLogLine = (
  level: "info" | "warn" | "error",
  message: string,
  data: Record<string, unknown> | undefined,
  now: () => Date,
): string => {
  try {
    return jsonLogLine(level, message, data, now);
  } catch {
    return JSON.stringify({
      level,
      msg: message,
      ts: null,
      logSerializationError: "log payload could not be serialized",
    });
  }
};

/** Derive every secret spelling that a Redis driver diagnostic might echo. */
export const redisUrlRedactions = (redisUrl: string): readonly string[] => {
  const redactions = new Set<string>([redisUrl]);
  try {
    const password = new URL(redisUrl).password;
    if (password.length > 0) {
      redactions.add(password);
      try {
        redactions.add(decodeURIComponent(password));
      } catch { // unread-failure: malformed percent escapes only mean there is no decoded spelling to add
        // Keep the URL-encoded spelling; malformed percent escapes cannot add a decoded form.
      }
    }
  } catch { // unread-failure: non-URL connection strings still redact verbatim; the parse error adds nothing
    // Host config currently accepts non-URL Redis connection strings; redact the raw value.
  }
  return [...redactions];
};

/**
 * The one boot warning for a `REDIS_URL` that reaches a network Redis without a
 * password (#69; rule in `domain/redis-credential-posture.ts`). Called by the
 * two processes that own the URL: the single-tenant host and the supervisor. A
 * worker's URL is the supervisor's, with a scoped ACL credential bound over it
 * when isolation is on, so the supervisor's line already covers it.
 */
export const warnIfRedisUnauthenticated = async (logger: LogPort, redisUrl: string): Promise<void> => {
  const target = await readRedisTarget(redisUrl);
  const warning = target && redisCredentialWarning(target);
  if (warning !== undefined) logger.warn(warning);
};

/** Build an observable Redis failure without allowing configured secrets into diagnostics. */
export const redisOperationFailure = (
  operation: string,
  error: unknown,
  redactions: readonly string[],
): HostError => {
  let diagnostic = safeErrorMessage(error);
  for (const secret of redactions) {
    if (secret.length > 0) diagnostic = diagnostic.replaceAll(secret, "[redacted]");
  }
  return { kind: "redis-unavailable", operation: `${operation} (${diagnostic})` };
};

export interface RedisDisconnectTarget {
  readonly name: string;
  readonly quit: () => Promise<unknown>;
}

/** Attempt every Redis close and reject once with all failures preserved. */
export const disconnectRedisClients = async (
  targets: readonly RedisDisconnectTarget[],
): Promise<void> => {
  const outcomes = await Promise.allSettled(
    targets.map(async (target) => target.quit()),
  );
  const failures = outcomes.flatMap((outcome, index) =>
    outcome.status === "rejected"
      ? [new Error(
          `${targets[index]!.name}: ${safeErrorMessage(outcome.reason)}`,
          { cause: outcome.reason },
        )]
      : [],
  );
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `Redis disconnect failed: ${failures.map((failure) => failure.message).join("; ")}`,
    );
  }
};

/**
 * A booted host's `onShutdown`. The three share nothing, so none waits for
 * another: traces still go out while an unreachable Redis is being given up on.
 */
export const closeInfrastructure = async (
  infrastructure: {
    readonly queueBackend: Pick<QueueBackend, "close"> | undefined;
    readonly observability: Pick<ObservabilityRuntime, "shutdown">;
    readonly redis: { readonly disconnect: () => Promise<void> };
  },
  logger: Pick<LogPort, "error">,
): Promise<void> => {
  const { queueBackend, observability, redis } = infrastructure;
  const outcomes = await Promise.allSettled([
    closeHitlQueueBackend(queueBackend, logger),
    observability.shutdown(),
    redis.disconnect(),
  ]);
  const failures = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason as unknown] : []));
  if (failures.length > 0) throw failures.length === 1 ? failures[0] : new AggregateError(failures, "Infrastructure cleanup failed");
};

/**
 * The sibling executable entrypoint: a compiled `.js` binary spawns its `.js`
 * sibling, while a source `.ts` run spawns `.ts`. `main-supervisor` and
 * `main-thin-init` share this so a compiled image never points at a missing `.ts`.
 */
export const resolveSiblingEntrypoint = (invokedScript: string | undefined, siblingBaseName: string): string => {
  const extension = invokedScript !== undefined && path.extname(invokedScript) === ".js" ? ".js" : ".ts";
  return path.join(path.dirname(invokedScript ?? ""), `${siblingBaseName}${extension}`);
};

/** Structured JSON logger shared by every executable shell entrypoint. */
export const createJsonConsoleLogger = (
  sink: JsonLogSink = consoleSink,
  now: () => Date = () => new Date(),
): LogPort => ({
  info: (message, data) => sink.info(renderLogLine("info", message, data, now)),
  warn: (message, data) => sink.warn(renderLogLine("warn", message, data, now)),
  error: (message, data) => sink.error(renderLogLine("error", message, data, now)),
});

/** A framework diagnostic's extra arguments as log data; an error contributes only its safe message. */
const diagnosticData = (args: readonly unknown[]): Record<string, unknown> | undefined =>
  args.length === 0 ? undefined : { detail: args.map((arg) => (arg instanceof Error ? safeErrorMessage(arg) : arg)) };

/**
 * The framework's diagnostics (export failures, swallowed observer faults, a
 * tracer running untraced) on the host's structured log instead of the console.
 * `debug` is dropped: the host log has no debug level, so only what the
 * framework reports at info or above reaches it.
 */
export const frameworkLoggerOver = (logger: LogPort): FrameworkLogger => ({
  debug: () => {},
  info: (message, ...args) => logger.info(message, diagnosticData(args)),
  warn: (message, ...args) => logger.warn(message, diagnosticData(args)),
  error: (message, ...args) => logger.error(message, diagnosticData(args)),
});

const HOST_SERVICE_NAME = nonEmptyString("fugue-host");

/**
 * Who this process is on every span. A tenant worker carries its tenant as
 * `service.namespace` (Application Insights shows `<namespace>.<name>` as the
 * role name), so each tenant is its own node in Foundry and the application map.
 */
export const observabilityResource = (tenant?: TenantId): TracingResource =>
  tenant === undefined
    ? { serviceName: HOST_SERVICE_NAME }
    : { serviceName: HOST_SERVICE_NAME, attributes: { "service.namespace": tenant, "fugue.tenant": tenant } };

/**
 * Run `serve` with observability started from the config's plan (parsed with
 * the config, so nothing is left to refuse here), and drain it if `serve`
 * throws. `serve` drains it on its own exit paths too (a failed boot, the
 * shutdown hook); the runtime drains once however many paths ask.
 */
export const withObservability = async (
  config: Pick<HostConfig, "observability">,
  logger: LogPort,
  resource: TracingResource,
  serve: (observability: ObservabilityRuntime) => Promise<void>,
  seams?: Partial<ObservabilitySeams>,
): Promise<void> => {
  const observability = await startObservability(config.observability, resource, logger, seams);
  try {
    await serve(observability);
  } catch (error) {
    await observability.shutdown();
    throw error;
  }
};

/**
 * The real process as a `ProcessSignalPort`: process-wide listeners and
 * `process.exit`. Only a binary entrypoint hands it to `registerSignalHandlers`;
 * library code and tests never touch the real process.
 */
export const realProcessSignalPort: ProcessSignalPort = {
  on: (event, listener) => { process.on(event, listener); },
  off: (event, listener) => { process.off(event, listener); },
  exit: (code) => process.exit(code),
};

export type HostLlmPlan =
  | { readonly provider: "anthropic"; readonly apiKey: string }
  | { readonly provider: "openai"; readonly apiKey: string; readonly baseUrl: string }
  | {
      readonly provider: "azure";
      readonly apiKey: string;
      readonly baseUrl: string;
      readonly apiVersion: string;
      readonly deployment: string;
      readonly model: string;
    }
  | { readonly provider: "cli"; readonly config: CliLlmConfig }
  | { readonly provider: "none" }
  | { readonly provider: "stub" };

/** Pure provider selection; `parseHostConfig` has already enforced required keys. */
export const planHostLlm = (config: HostConfig): HostLlmPlan =>
  match(config)
    .with({ LLM_PROVIDER: "none" }, (): HostLlmPlan => ({ provider: "none" }))
    .with({ LLM_PROVIDER: "stub" }, (): HostLlmPlan => ({ provider: "stub" }))
    .with({ LLM_PROVIDER: "anthropic" }, (c): HostLlmPlan => ({
      provider: "anthropic",
      apiKey: c.ANTHROPIC_API_KEY,
    }))
    .with({ LLM_PROVIDER: "openai" }, (c): HostLlmPlan => ({
      provider: "openai",
      apiKey: c.OPENAI_API_KEY,
      baseUrl: "https://api.openai.com/v1",
    }))
    .with({ LLM_PROVIDER: "cli" }, (c): HostLlmPlan => ({
      provider: "cli",
      config: {
        defaultBackend: c.CLI_LLM_DEFAULT_BACKEND,
        fallback: c.CLI_LLM_FALLBACK,
        timeoutMs: c.CLI_LLM_TIMEOUT_MS,
      },
    }))
    .with({ LLM_PROVIDER: "azure" }, (c): HostLlmPlan => {
      const endpoint = c.AZURE_OPENAI_ENDPOINT.replace(/\/$/, "");
      const deployment = c.AZURE_OPENAI_DEPLOYMENT;
      return {
        provider: "azure",
        apiKey: c.AZURE_OPENAI_API_KEY,
        baseUrl: `${endpoint}/openai/deployments/${deployment}`,
        apiVersion: c.AZURE_OPENAI_API_VERSION,
        deployment,
        model: c.AZURE_OPENAI_MODEL,
      };
    })
    .exhaustive();

/** Bind the provider's effective model policy at host composition. */
export const hostLlmPricingModel = (config: HostConfig): LlmPricingModel => {
  const plan = planHostLlm(config);
  if (plan.provider === "azure") return { kind: "fixed", model: llmModelId(plan.model) };
  if (plan.provider === "cli") return { kind: "unpriced" };
  return { kind: "request" };
};

type LoadAnthropicClient = (apiKey: string) => Promise<LlmClient>;

const loadAnthropicClient: LoadAnthropicClient = async (apiKey) => {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  return new AnthropicLlmClient(new Anthropic({ apiKey }));
};

/** Materialize the pure provider plan at the executable shell boundary. */
export const createHostLlmClient = async (
  config: HostConfig,
  loadAnthropic: LoadAnthropicClient = loadAnthropicClient,
): Promise<LlmClient> => {
  const plan = planHostLlm(config);
  return match(plan)
    .with({ provider: "anthropic" }, ({ apiKey }) => loadAnthropic(apiKey))
    .with({ provider: "azure" }, (azure) =>
      new OpenAILlmClient({
        apiKey: azure.apiKey,
        baseUrl: azure.baseUrl,
        apiVersion: azure.apiVersion,
        modelOverride: azure.deployment,
      }))
    .with({ provider: "openai" }, ({ apiKey, baseUrl }) =>
      new OpenAILlmClient({ apiKey, baseUrl }))
    .with({ provider: "cli" }, ({ config: cliConfig }) =>
      createCliLlmClient({ config: cliConfig }))
    .with({ provider: "none" }, () => createNoneLlmClient())
    .with({ provider: "stub" }, () => createStubLlmClient())
    .exhaustive();
};
