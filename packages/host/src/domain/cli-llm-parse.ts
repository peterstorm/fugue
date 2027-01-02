/**
 * Shared pure types, allowlist environment filtering, and parsing primitives
 * for CLI LLM backends.
 *
 * Strictly pure: no `node:*` imports, no `Buffer`, no `process`, no clock reads.
 */

import { sanitizeCount } from "@fuguejs/framework";
import type { TokenUsage } from "@fuguejs/framework";

export type UnknownRecord = Readonly<Record<string, unknown>>;

export type CliEffort = "low" | "medium" | "high";

export interface CliLaunchPlan {
  readonly argv: readonly [string, ...string[]];
  readonly stdin: string;
  readonly env: Readonly<Record<string, string>>;
  /** Relative paths under `runDir` mapped to UTF-8 contents to write before spawn. */
  readonly files: Readonly<Record<string, string>>;
}

export interface CliBackendPlanInput {
  readonly system: string;
  readonly user: string;
  readonly jsonSchema: Record<string, unknown>;
  readonly runDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly thinking?: { readonly type: "enabled"; readonly budgetTokens: number } | undefined;
}

export type CliProcessOutcome =
  | {
      readonly kind: "exited";
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
      readonly stdoutTruncated: boolean;
      readonly stderrTruncated: boolean;
    }
  | {
      readonly kind: "timed-out";
      readonly timeoutMs: number;
      readonly stderr: string;
    }
  | { readonly kind: "aborted" }
  | {
      readonly kind: "spawn-error";
      readonly code?: string | undefined;
      readonly message: string;
    };

export type CliExitedOutcome = Extract<CliProcessOutcome, { kind: "exited" }>;

export type CliAttemptOutcome =
  | {
      readonly kind: "structured-answer";
      readonly value: unknown;
      readonly rawText: string;
      readonly thinking?: string | undefined;
      readonly usage?: TokenUsage | undefined;
    }
  | {
      readonly kind: "text-answer";
      readonly text: string;
      readonly thinking?: string | undefined;
      readonly usage?: TokenUsage | undefined;
    }
  | {
      readonly kind: "isolation-violation";
      readonly reason: string;
      readonly usage?: TokenUsage | undefined;
    }
  | {
      readonly kind: "schema-enforcement-failed";
      readonly message: string;
      readonly usage?: TokenUsage | undefined;
    }
  | {
      readonly kind: "truncated";
      readonly message: string;
      readonly usage?: TokenUsage | undefined;
    }
  | {
      readonly kind: "cli-error";
      readonly diagnostic: string;
      readonly usage?: TokenUsage | undefined;
    }
  | {
      readonly kind: "empty-output";
      readonly diagnostic: string;
      readonly usage?: TokenUsage | undefined;
    };

/**
 * Shared minimal environment allowlist passed to CLI subprocesses.
 * Host secrets and runtime-injection hooks are never forwarded.
 */
export const BASE_CLI_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "LANG",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "NIX_SSL_CERT_FILE",
  "LD_LIBRARY_PATH",
]);

/**
 * Build a minimal subprocess environment from `env` containing only the shared
 * base allowlist, any `LC_*` locale variable, `extraAllowed`, and `forced` overrides.
 */
export const buildAllowedCliEnv = (
  env: Readonly<Record<string, string | undefined>>,
  extraAllowed: readonly string[],
  forced?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
  const extra = new Set(extraAllowed);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (BASE_CLI_ENV_ALLOWLIST.has(key) || key.startsWith("LC_") || extra.has(key)) {
      out[key] = value;
    }
  }
  if (forced !== undefined) {
    for (const [key, value] of Object.entries(forced)) out[key] = value;
  }
  return Object.freeze(out);
};

export const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Parse one NDJSON line as a JSON object; non-JSON or non-object lines return `undefined`. */
export const parseJsonLine = (line: string): UnknownRecord | undefined => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    // unread-failure: non-JSON lines in CLI stdout (progress banners, warnings) are ignored by the NDJSON parser
    return undefined;
  }
};

/** Parse all JSON-object lines in a multi-line stdout stream. */
export const parseJsonLines = (stdout: string): readonly UnknownRecord[] => {
  const frames: UnknownRecord[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const frame = parseJsonLine(line);
    if (frame !== undefined) frames.push(frame);
  }
  return frames;
};

export const nonEmptyTrimmed = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const safeNonNegInt = (n: number): number =>
  Math.min(Number.MAX_SAFE_INTEGER, Math.floor(sanitizeCount(n)));

export const readNonNegInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? safeNonNegInt(value)
    : undefined;

const UTF8_ENCODER = new TextEncoder();

export const utf8ByteLength = (text: string): number => UTF8_ENCODER.encode(text).byteLength;

export const joinPosix = (dir: string, ...segments: readonly string[]): string => {
  const base = dir.replace(/\/+$/, "");
  const cleanSegments = segments.map((s) => s.replace(/^\/+/, "").replace(/\/+$/, ""));
  return [base, ...cleanSegments.filter((s) => s.length > 0)].join("/");
};

/** Map Fugue's thinking budget tokens to a discrete CLI effort level. */
export const thinkingToEffort = (
  thinking: { readonly type: "enabled"; readonly budgetTokens: number } | undefined,
): CliEffort | undefined => {
  if (thinking === undefined) return undefined;
  if (thinking.budgetTokens <= 2_048) return "low";
  if (thinking.budgetTokens <= 10_000) return "medium";
  return "high";
};

/**
 * Normalize untrusted CLI token counts into safe non-negative integers where
 * `cacheWriteTokens + cacheReadTokens <= tokensIn` always holds.
 */
export const normalizeCliUsage = (raw: {
  readonly tokensIn?: number | undefined;
  readonly tokensOut?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly cacheReadTokens?: number | undefined;
}): TokenUsage => {
  const tokensIn = safeNonNegInt(raw.tokensIn ?? 0);
  const tokensOut = safeNonNegInt(raw.tokensOut ?? 0);
  const cacheWriteTokens = Math.min(tokensIn, safeNonNegInt(raw.cacheWriteTokens ?? 0));
  const cacheReadTokens = Math.min(
    tokensIn - cacheWriteTokens,
    safeNonNegInt(raw.cacheReadTokens ?? 0),
  );
  return { tokensIn, tokensOut, cacheWriteTokens, cacheReadTokens };
};

/**
 * On failed CLI outcomes, an all-zero token report (`tokensIn === 0 && tokensOut === 0`)
 * is indistinguishable from unreported usage and must be treated as unknown (`undefined`).
 */
export const failureUsageOf = (usage: TokenUsage | undefined): TokenUsage | undefined =>
  usage !== undefined && (usage.tokensIn > 0 || usage.tokensOut > 0) ? usage : undefined;
