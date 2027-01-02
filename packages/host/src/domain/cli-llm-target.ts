/**
 * CLI LLM target grammar and fallback chain planning (pure).
 *
 * Syntax:
 * - `claude:<model>`
 * - `agy:<model>`
 * - `pi:[<provider>/]<model>[:<thinking>]`
 *
 * When a node's `model` omits the `<backend>:` prefix, `parseCliLlmTarget`
 * interprets it against the host's configured `CLI_LLM_DEFAULT_BACKEND`.
 * Fallback entries always require an explicit backend prefix.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";

export const CLI_LLM_BACKENDS = ["claude", "agy", "pi"] as const;
export type CliLlmBackend = (typeof CLI_LLM_BACKENDS)[number];

export const PI_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

/** Maximum number of explicit fallback targets permitted in `CLI_LLM_FALLBACK`. */
export const MAX_CLI_LLM_FALLBACK = 8;

export type CliLlmTarget =
  | { readonly backend: "claude"; readonly model: string }
  | { readonly backend: "agy"; readonly model: string }
  | {
      readonly backend: "pi";
      readonly provider?: string | undefined;
      readonly model: string;
      readonly thinking?: PiThinkingLevel | undefined;
    };

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PI_PROVIDER_RE = /^[A-Za-z0-9._-]+$/;
const PI_THINKING_SET: ReadonlySet<string> = new Set(PI_THINKING_LEVELS);
const EMPTY_TARGETS: readonly CliLlmTarget[] = Object.freeze([]);

const checkHygiene = (raw: string, label: string): string | undefined => {
  if (raw.length === 0 || raw.trim().length === 0) return `${label} must not be empty`;
  if (raw !== raw.trim()) return `${label} must not have leading or trailing whitespace`;
  if (CONTROL_CHAR_RE.test(raw)) return `${label} must not contain ASCII control characters`;
  return undefined;
};

const checkSegment = (segment: string, label: string): string | undefined => {
  const hygiene = checkHygiene(segment, label);
  if (hygiene !== undefined) return hygiene;
  if (/\s/.test(segment)) return `${label} must not contain whitespace`;
  if (segment.startsWith("-")) return `${label} must not start with '-'`;
  return undefined;
};

const extractExplicitPrefix = (
  raw: string,
): { readonly backend: CliLlmBackend; readonly body: string } | undefined => {
  for (const backend of CLI_LLM_BACKENDS) {
    const prefix = `${backend}:`;
    if (raw.startsWith(prefix)) {
      return { backend, body: raw.slice(prefix.length) };
    }
  }
  return undefined;
};

const isPiThinkingLevel = (value: string): value is PiThinkingLevel =>
  PI_THINKING_SET.has(value);

const parsePiProviderAndRest = (
  body: string,
): Result<{ readonly provider?: string | undefined; readonly rest: string }, string> => {
  const slashIdx = body.indexOf("/");
  if (slashIdx === -1) return ok({ rest: body });
  const provider = body.slice(0, slashIdx);
  const rest = body.slice(slashIdx + 1);
  const providerError = checkSegment(provider, "pi provider");
  if (providerError !== undefined) return err(providerError);
  if (!PI_PROVIDER_RE.test(provider)) {
    return err(`pi provider '${provider}' must match /^[A-Za-z0-9._-]+$/`);
  }
  return ok({ provider, rest });
};

const parsePiTarget = (body: string): Result<CliLlmTarget, string> => {
  const hygiene = checkHygiene(body, "pi model target");
  if (hygiene !== undefined) return err(hygiene);

  const split = parsePiProviderAndRest(body);
  if (!split.ok) return split;

  const { provider, rest } = split.value;
  const colonIdx = rest.lastIndexOf(":");
  const model = colonIdx === -1 ? rest : rest.slice(0, colonIdx);
  const thinkingRaw = colonIdx === -1 ? undefined : rest.slice(colonIdx + 1);

  const modelError = checkSegment(model, "pi model");
  if (modelError !== undefined) return err(modelError);

  if (thinkingRaw !== undefined && !isPiThinkingLevel(thinkingRaw)) {
    return err(
      `pi thinking level '${thinkingRaw}' must be one of: ${PI_THINKING_LEVELS.join(", ")}`,
    );
  }
  const thinking: PiThinkingLevel | undefined = thinkingRaw;
  return ok({
    backend: "pi",
    ...(provider === undefined ? {} : { provider }),
    model,
    ...(thinking === undefined ? {} : { thinking }),
  });
};

const parseTargetBody = (
  backend: CliLlmBackend,
  body: string,
): Result<CliLlmTarget, string> =>
  match(backend)
    .with("claude", "agy", (b) => {
      const error = checkSegment(body, `${b} model`);
      return error === undefined ? ok({ backend: b, model: body }) : err(error);
    })
    .with("pi", () => parsePiTarget(body))
    .exhaustive();

/** Parse a CLI LLM target; an unprefixed value uses `defaultBackend`. */
export const parseCliLlmTarget = (
  raw: string,
  defaultBackend: CliLlmBackend,
): Result<CliLlmTarget, string> => {
  const hygiene = checkHygiene(raw, "CLI LLM target");
  if (hygiene !== undefined) return err(hygiene);
  const prefixed = extractExplicitPrefix(raw);
  return prefixed === undefined
    ? parseTargetBody(defaultBackend, raw)
    : parseTargetBody(prefixed.backend, prefixed.body);
};

/** Parse a CLI LLM target requiring an explicit `claude:`, `agy:`, or `pi:` prefix. */
export const parseExplicitCliLlmTarget = (raw: string): Result<CliLlmTarget, string> => {
  const hygiene = checkHygiene(raw, "CLI LLM target");
  if (hygiene !== undefined) return err(hygiene);
  const prefixed = extractExplicitPrefix(raw);
  if (prefixed === undefined) {
    return err(`CLI LLM target must start with one of: ${CLI_LLM_BACKENDS.map((b) => `${b}:`).join(", ")}`);
  }
  return parseTargetBody(prefixed.backend, prefixed.body);
};

/** Canonical string form of a parsed target; round-trips through `parseExplicitCliLlmTarget`. */
export const formatCliLlmTarget = (target: CliLlmTarget): string =>
  match(target)
    .with({ backend: "claude" }, ({ model }) => `claude:${model}`)
    .with({ backend: "agy" }, ({ model }) => `agy:${model}`)
    .with({ backend: "pi" }, ({ provider, model, thinking }) => {
      const prefix = provider === undefined ? "" : `${provider}/`;
      const suffix = thinking === undefined ? "" : `:${thinking}`;
      return `pi:${prefix}${model}${suffix}`;
    })
    .exhaustive();

/**
 * Parse a comma-separated list of explicit CLI LLM fallback targets.
 * Rejects empty entries (e.g. trailing commas), invalid prefixes, duplicates,
 * and lists longer than `MAX_CLI_LLM_FALLBACK`.
 */
export const parseCliLlmFallbackList = (
  raw: string | undefined,
): Result<readonly CliLlmTarget[], string> => {
  if (raw === undefined || raw.trim() === "") return ok(EMPTY_TARGETS);
  const targets: CliLlmTarget[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) return err("CLI_LLM_FALLBACK must not contain empty entries");
    const parsed = parseExplicitCliLlmTarget(trimmed);
    if (!parsed.ok) return err(`CLI_LLM_FALLBACK entry '${trimmed}': ${parsed.error}`);
    const key = formatCliLlmTarget(parsed.value);
    if (seen.has(key)) return err(`CLI_LLM_FALLBACK contains duplicate target '${key}'`);
    seen.add(key);
    targets.push(parsed.value);
    if (targets.length > MAX_CLI_LLM_FALLBACK) {
      return err(`CLI_LLM_FALLBACK must list at most ${MAX_CLI_LLM_FALLBACK} targets`);
    }
  }
  return ok(Object.freeze(targets));
};

/** Build the ordered, deduplicated attempt chain starting with `primary`. */
export const buildAttemptChain = (
  primary: CliLlmTarget,
  fallback: readonly CliLlmTarget[],
): readonly [CliLlmTarget, ...CliLlmTarget[]] => {
  const seen = new Set<string>([formatCliLlmTarget(primary)]);
  const rest: CliLlmTarget[] = [];
  for (const candidate of fallback) {
    const key = formatCliLlmTarget(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      rest.push(candidate);
    }
  }
  return [primary, ...rest];
};
