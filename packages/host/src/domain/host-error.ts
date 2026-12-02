/**
 * HostError — Discriminated union for all host-level errors.
 *
 * Each variant maps to a specific HTTP status code. Expected domain failures
 * use Result<T, HostError>; value-object smart constructors may throw when a
 * caller attempts to forge an invalid invariant (for example Retry-After).
 */

import { match, P } from "ts-pattern";
import type { z } from "zod";
import type { DagId, RunId } from "@fuguejs/framework";
import { tryDagId, tryNodeId, tryRunId } from "@fuguejs/framework";
import type { CapabilityCatalogInvalid, CatalogFault } from "./capability-catalog.js";
import type { AgentClientId } from "./auth.js";
import { parseEntraClientId } from "./entra-guid.js";
import type {
  DelegatedAuthorizationHeaderName,
  DelegatedTokenInvalidReason,
  DelegationNotEstablishedReason,
  DelegationUnavailableKey,
  IdentityConfigFault,
  NonEmptyArray,
  RequirementRef,
  RunAuthorityRefusal,
  RunAuthorityRefusalHttpStatus,
  RunAuthorityRefusalStatus,
} from "./run-authority-contract.js";
import { tenantId, type TenantId } from "./tenant-id.js";

// Zod 4 re-exports $ZodIssue as the canonical issue type
type ZodIssue = z.core.$ZodIssue;

declare const __retryAfterSecondsBrand: unique symbol;
export type RetryAfterSeconds = number & {
  readonly [__retryAfterSecondsBrand]: "RetryAfterSeconds";
};

/** HTTP Retry-After delay-seconds grammar (RFC integer form). */
export const retryAfterSeconds = (value: number): RetryAfterSeconds => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("retryAfterSeconds must be a non-negative safe integer");
  }
  return value as RetryAfterSeconds;
};

export type HostError =
  | { readonly kind: "git-clone-failed"; readonly url: string; readonly message: string }
  | { readonly kind: "git-pull-failed"; readonly message: string }
  | { readonly kind: "git-timeout"; readonly operation: string }
  | { readonly kind: "git-spawn-failed"; readonly operation: string; readonly message: string }
  | { readonly kind: "import-failed"; readonly path: string; readonly message: string; readonly stack?: string }
  | { readonly kind: "validation-failed"; readonly path: string; readonly issues: readonly ZodIssue[] }
  | { readonly kind: "no-default-export"; readonly path: string }
  | { readonly kind: "dag-not-found"; readonly dagId: DagId; readonly available: readonly DagId[] }
  | { readonly kind: "dag-disabled"; readonly dagId: DagId; readonly reason: string }
  // `circuit-open` is NOT `dag-disabled`. Both are 503, but disabled is an
  // administrative state a client cannot wait out, while an open circuit clears
  // on its own after the breaker's cooldown. Reusing one kind for both left
  // clients unable to tell them apart. Carries its OWN backoff (the same shape
  // `tenant-over-quota` uses) so the advertised Retry-After tracks the DAG's
  // configured `resetTimeoutMs` / `CIRCUIT_BREAKER_COOLDOWN_MS` instead of a
  // hardcoded constant.
  | {
      readonly kind: "circuit-open";
      readonly dagId: DagId;
      readonly retryAfterSeconds: RetryAfterSeconds;
    }
  | { readonly kind: "global-concurrency-exceeded" }
  | { readonly kind: "dag-concurrency-exceeded"; readonly dagId: DagId }
  | { readonly kind: "timeout"; readonly dagId: DagId; readonly runId: RunId; readonly timeoutMs: number }
  | { readonly kind: "redis-unavailable"; readonly operation: string }
  | {
      readonly kind: "spend-ledger-unavailable";
      readonly backend: "file";
      readonly operation: "create" | "read" | "add";
      readonly message: string;
    }
  | { readonly kind: "bun-install-failed"; readonly message: string }
  | { readonly kind: "config-invalid"; readonly message: string }
  // A CLIENT-SUPPLIED tenant register/reconfigure body that is semantically
  // invalid (e.g. negative `maxConcurrentRuns`, missing `team`). Distinct from
  // `config-invalid` (a HOST config-load fault → 500): a bad request body is the
  // CALLER's error → 400. Carries a non-leaking message naming only the field
  // class at fault, never another tenant.
  | { readonly kind: "tenant-config-invalid"; readonly message: string }
  | { readonly kind: "input-validation-failed"; readonly dagId: DagId; readonly issues: readonly ZodIssue[] }
  | { readonly kind: "dag-validation-failed"; readonly dagId: DagId; readonly reason: string; readonly message: string }
  | { readonly kind: "body-parse-failed"; readonly dagId: DagId; readonly message: string }
  | { readonly kind: "discovery-failed"; readonly dagsRoot: string; readonly message: string }
  | { readonly kind: "async-result-expired"; readonly runId: RunId }
  | { readonly kind: "run-not-found"; readonly runId: RunId }
  | { readonly kind: "run-lease-lost"; readonly runId: RunId }
  | { readonly kind: "run-not-suspended"; readonly runId: RunId; readonly status: string }
  /** A re-authorization presentation for a run not parked awaiting one (AD-13, FR-027): unknown, ended, evicted or already re-authorized. */
  | { readonly kind: "run-not-awaiting-reauthorization"; readonly runId: RunId }
  | { readonly kind: "notification-failed"; readonly operation: string }
  | { readonly kind: "unauthorized"; readonly reason: string }
  | { readonly kind: "forbidden"; readonly dagId: DagId; readonly callerTeam: string; readonly dagTeam: string }
  | { readonly kind: "team-already-exists"; readonly team: string }
  | { readonly kind: "team-not-found"; readonly team: string }
  // ── Multi-tenant supervisor errors (AD-10) ────────────────────────────────
  // These three are the supervisor-boundary tenant errors. They live in the
  // SAME union as every other host error so the single `httpStatusFor` /
  // `formatHostError` mapping stays authoritative and exhaustive (rejected
  // alternative: a separate supervisor error type whose status mapping could
  // drift from this one).
  //
  // `tenant-unknown` (FR-040, US3): the caller did not resolve to a registered
  // tenant — either no such tenant, or the caller is not authorized for it. It
  // carries NO tenant id and NO discriminating field ON PURPOSE: the response
  // (404/401) must never let a caller probe the existence or state of another
  // tenant. Keeping "no such tenant" and "not your tenant" structurally
  // identical is the non-leakage guarantee, enforced in the type, not a comment.
  | { readonly kind: "tenant-unknown" }
  // `tenant-over-quota` (SC-012, FR-041): THIS tenant exceeded its own
  // admission ceiling. 429 + Retry-After. The `retryAfterSeconds` is carried on
  // the error (data, not a hardcoded header) so admission can compute a tenant-
  // specific backoff. It names no other tenant — one tenant's saturation can
  // never surface as another tenant's error (FR-041).
  | { readonly kind: "tenant-over-quota"; readonly tenant: TenantId; readonly retryAfterSeconds: RetryAfterSeconds }
  // `worker-unavailable` (SC-012, FR-041, AD-8): the owning tenant's worker is
  // crashed/draining/unreachable. 503 for THAT tenant only — a worker fault is
  // contained to its tenant and never bleeds into another's request path.
  | { readonly kind: "worker-unavailable"; readonly tenant: TenantId }
  | { readonly kind: "internal-invariant-violated"; readonly message: string; readonly context: Record<string, unknown> }
  // A FILESYSTEM purge step failed (EPERM/EBUSY/ENOENT etc.) while reclaiming a
  // deregistered tenant's on-disk mount during the grace-window purge. Distinct
  // from `redis-unavailable` ON PURPOSE: this is a local-fs fault, NOT a Redis
  // outage, so anything alerting on `redis-unavailable` must not be tripped by an
  // fs failure. 500 (a local IO fault is a host-side error, not a downstream
  // unavailability). Best-effort: collected into the purge's `failedSteps`.
  | { readonly kind: "fs-purge-failed"; readonly message: string }
  // The boot refusal of a capability catalog arriving as data (AS-009, FR-005):
  // every fault, never a value. Each entry fault names its capability (the key
  // as given); a catalog that is not a record names none. 500: a host
  // configuration fault, returned by createHost before anything connects,
  // routes or binds.
  | CapabilityCatalogInvalid
  // The boot refusal of the identity topology (AS-013, AS-033, FR-019): a
  // configured Entra leg that is incomplete or inconsistent, or the removed
  // ENTRA_CLIENT_ID, with every fault, naming keys and agent clients, never a
  // secret. 500: a host configuration fault, returned by createHost before
  // anything connects, routes or binds.
  | { readonly kind: "identity-config-invalid"; readonly faults: NonEmptyArray<IdentityConfigFault> }
  // A run refused its authority (CT-1), at one status per refusal kind (and per
  // reason for `delegation-not-established`). The refusal names only checks,
  // keys, nodes and capabilities, so it is curated at EVERY status: a 503
  // `capability-unknown` keeps its message and details (`SERVER_STATUS_DISCLOSURE`).
  | { readonly kind: "run-authority-refused"; readonly refusal: RunAuthorityRefusal };

export type HostErrorKind = HostError["kind"];

/**
 * THE set of HostError kinds, as data. Exported so a test can prove a per-kind
 * policy table (the Retry-After policy) covers every kind at RUNTIME: this
 * package excludes `src/__tests__` from `tsc`, so a `satisfies Record<...>` in
 * a test is never checked and a newly added kind would otherwise ship with an
 * unreviewed backoff.
 */
export const HOST_ERROR_KINDS = Object.freeze({
  "git-clone-failed": true,
  "git-pull-failed": true,
  "git-timeout": true,
  "git-spawn-failed": true,
  "import-failed": true,
  "validation-failed": true,
  "no-default-export": true,
  "dag-not-found": true,
  "dag-disabled": true,
  "circuit-open": true,
  "global-concurrency-exceeded": true,
  "dag-concurrency-exceeded": true,
  timeout: true,
  "redis-unavailable": true,
  "spend-ledger-unavailable": true,
  "bun-install-failed": true,
  "config-invalid": true,
  "tenant-config-invalid": true,
  "input-validation-failed": true,
  "dag-validation-failed": true,
  "body-parse-failed": true,
  "discovery-failed": true,
  "async-result-expired": true,
  "run-not-found": true,
  "run-lease-lost": true,
  "run-not-suspended": true,
  "run-not-awaiting-reauthorization": true,
  "notification-failed": true,
  unauthorized: true,
  forbidden: true,
  "team-already-exists": true,
  "team-not-found": true,
  "tenant-unknown": true,
  "tenant-over-quota": true,
  "worker-unavailable": true,
  "internal-invariant-violated": true,
  "fs-purge-failed": true,
  "capability-catalog-invalid": true,
  "identity-config-invalid": true,
  "run-authority-refused": true,
} satisfies Record<HostErrorKind, true>);

const hostErrorKindOf = (value: string): HostErrorKind | undefined =>
  Object.hasOwn(HOST_ERROR_KINDS, value) ? value as HostErrorKind : undefined;

type SnapshotResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false };

const snapshotUnknown = (
  value: unknown,
  ancestors: WeakSet<object> = new WeakSet(),
  depth = 0,
): SnapshotResult => {
  if (
    value === null || value === undefined || typeof value === "string" ||
    typeof value === "number" || typeof value === "boolean" ||
    typeof value === "bigint" || typeof value === "symbol"
  ) return { ok: true, value };
  if (typeof value !== "object" || depth > 32) return { ok: false };

  try {
    if (ancestors.has(value)) return { ok: false };
    ancestors.add(value);
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const item = snapshotUnknown(value[index], ancestors, depth + 1);
        if (!item.ok) return item;
        copy.push(item.value);
      }
      return { ok: true, value: Object.freeze(copy) };
    }

    const copy = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") continue;
      const property = snapshotUnknown(
        (value as Record<string, unknown>)[key],
        ancestors,
        depth + 1,
      );
      if (!property.ok) return property;
      // Plain assignment is enough: `copy` has a null prototype, so no inherited
      // setter can intercept it, and the `Object.freeze` below already makes
      // every own property non-writable and non-configurable.
      copy[key] = property.value;
    }
    return { ok: true, value: Object.freeze(copy) };
  } catch {
    return { ok: false };
  } finally {
    ancestors.delete(value);
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(isString);
const hasExactOwnStringKeys = (
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean => {
  const allowed = new Set([...required, ...optional]);
  const actual = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key)) &&
    actual.every((key) => allowed.has(key));
};

const isOptionalBoolean = (value: unknown): boolean =>
  value === undefined || typeof value === "boolean";
const isOptionalString = (value: unknown): boolean =>
  value === undefined || isString(value);
const isNumberOrBigInt = (value: unknown): value is number | bigint =>
  typeof value === "number" || typeof value === "bigint";
const isPrimitive = (value: unknown): boolean =>
  value === null || value === undefined ||
  typeof value === "string" || typeof value === "number" ||
  typeof value === "symbol" || typeof value === "bigint" ||
  typeof value === "boolean";

function isIssueArray(value: unknown): value is readonly ZodIssue[] {
  return Array.isArray(value) && value.every(isIssue);
}

const isIssueMatrix = (value: unknown): value is readonly (readonly ZodIssue[])[] =>
  Array.isArray(value) && value.every(isIssueArray);

type IssuePayloadParser = (value: Record<string, unknown>) => boolean;

const isInvalidFormatPayload = (value: Record<string, unknown>): boolean =>
  isString(value.format) &&
  match(value.format)
    .with("regex", () => isString(value.pattern))
    .with("starts_with", () => isString(value.prefix))
    .with("ends_with", () => isString(value.suffix))
    .with("includes", () => isString(value.includes))
    .otherwise(() => isOptionalString(value.pattern));

/** Exhaustive parser table for Zod 4's closed `$ZodIssue` discriminants. */
const ISSUE_PAYLOAD_PARSERS = Object.freeze({
  invalid_type: (value) => isString(value.expected),
  too_big: (value) =>
    isString(value.origin) && isNumberOrBigInt(value.maximum) &&
    isOptionalBoolean(value.inclusive) && isOptionalBoolean(value.exact),
  too_small: (value) =>
    isString(value.origin) && isNumberOrBigInt(value.minimum) &&
    isOptionalBoolean(value.inclusive) && isOptionalBoolean(value.exact),
  invalid_format: isInvalidFormatPayload,
  not_multiple_of: (value) => typeof value.divisor === "number",
  unrecognized_keys: (value) => isStringArray(value.keys),
  invalid_union: (value) =>
    isIssueMatrix(value.errors) && isOptionalString(value.discriminator) &&
    (value.inclusive === undefined || value.inclusive === true ||
      (value.inclusive === false && value.errors.length === 0)),
  invalid_key: (value) =>
    (value.origin === "map" || value.origin === "record") &&
    isIssueArray(value.issues),
  invalid_element: (value) =>
    (value.origin === "map" || value.origin === "set") &&
    Object.hasOwn(value, "key") && isIssueArray(value.issues),
  invalid_value: (value) => Array.isArray(value.values) && value.values.every(isPrimitive),
  custom: (value) => value.params === undefined || isRecord(value.params),
} satisfies Record<ZodIssue["code"], IssuePayloadParser>);

type ZodIssueCode = keyof typeof ISSUE_PAYLOAD_PARSERS;
const isIssueCode = (value: unknown): value is ZodIssueCode =>
  isString(value) && Object.hasOwn(ISSUE_PAYLOAD_PARSERS, value);

function isIssue(value: unknown): value is ZodIssue {
  if (
    !isRecord(value) || !isIssueCode(value.code) || !isString(value.message) ||
    !Array.isArray(value.path) ||
    !value.path.every((part) =>
      typeof part === "string" || typeof part === "number" || typeof part === "symbol"
    )
  ) return false;
  return ISSUE_PAYLOAD_PARSERS[value.code](value);
}

/**
 * Rebuild a branded id from an untrusted wire value through its own smart
 * constructor — the only way a brand is minted at this authority boundary, so
 * an erased brand cannot be forged. Shared by all three id parsers below so a
 * change to the rule (say, rejecting a non-string differently) cannot be
 * remembered at one and forgotten at another.
 */
const parseBranded = <B>(
  parse: (raw: string) => { readonly ok: true; readonly value: B } | { readonly ok: false },
) => (value: unknown): B | undefined => {
  if (!isString(value)) return undefined;
  const parsed = parse(value);
  return parsed.ok ? parsed.value : undefined;
};

const parseDagId = parseBranded(tryDagId);

const parseDagIds = (value: unknown): readonly DagId[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const parsed: DagId[] = [];
  for (const candidate of value) {
    const id = parseDagId(candidate);
    if (id === undefined) return undefined;
    parsed.push(id);
  }
  return Object.freeze(parsed);
};

const parseRunId = parseBranded(tryRunId);

const parseTenantId = parseBranded(tenantId);

const frozenHostError = <E extends HostError>(error: E): E => Object.freeze(error);

type Snapshot = Readonly<Record<string, unknown>>;
type KindParser<K extends HostErrorKind> = (
  snapshot: Snapshot,
) => Extract<HostError, { readonly kind: K }> | undefined;

const isRetryAfterSeconds = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** `{ kind, message }` variants: one string payload field named `message`. */
const messageOnly = <E extends HostError>(
  build: (message: string) => E,
): ((snapshot: Snapshot) => E | undefined) =>
(snapshot) =>
  hasExactOwnStringKeys(snapshot, ["kind", "message"]) && isString(snapshot.message)
    ? frozenHostError(build(snapshot.message))
    : undefined;

/** `{ kind, operation }` variants: one string payload field named `operation`. */
const operationOnly = <E extends HostError>(
  build: (operation: string) => E,
): ((snapshot: Snapshot) => E | undefined) =>
(snapshot) =>
  hasExactOwnStringKeys(snapshot, ["kind", "operation"]) && isString(snapshot.operation)
    ? frozenHostError(build(snapshot.operation))
    : undefined;

/** `{ kind, runId }` variants: one branded run id rebuilt through its constructor. */
const runIdOnly = <E extends HostError>(
  build: (runId: RunId) => E,
): ((snapshot: Snapshot) => E | undefined) =>
(snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "runId"])) return undefined;
  const runId = parseRunId(snapshot.runId);
  return runId === undefined ? undefined : frozenHostError(build(runId));
};

/** `{ kind, team }` variants: one string payload field named `team`. */
const teamOnly = <E extends HostError>(
  build: (team: string) => E,
): ((snapshot: Snapshot) => E | undefined) =>
(snapshot) =>
  hasExactOwnStringKeys(snapshot, ["kind", "team"]) && isString(snapshot.team)
    ? frozenHostError(build(snapshot.team))
    : undefined;

const parseImportFailed: KindParser<"import-failed"> = (snapshot) => {
  if (
    !hasExactOwnStringKeys(snapshot, ["kind", "path", "message"], ["stack"]) ||
    !isString(snapshot.path) || !isString(snapshot.message)
  ) return undefined;
  if (!Object.hasOwn(snapshot, "stack") || snapshot.stack === undefined) {
    return frozenHostError({ kind: "import-failed", path: snapshot.path, message: snapshot.message });
  }
  return isString(snapshot.stack)
    ? frozenHostError({
        kind: "import-failed",
        path: snapshot.path,
        message: snapshot.message,
        stack: snapshot.stack,
      })
    : undefined;
};

const parseDagNotFound: KindParser<"dag-not-found"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "dagId", "available"])) return undefined;
  const dagId = parseDagId(snapshot.dagId);
  const available = parseDagIds(snapshot.available);
  return dagId === undefined || available === undefined
    ? undefined
    : frozenHostError({ kind: "dag-not-found", dagId, available });
};

const parseCircuitOpen: KindParser<"circuit-open"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "dagId", "retryAfterSeconds"])) return undefined;
  const dagId = parseDagId(snapshot.dagId);
  const seconds = snapshot.retryAfterSeconds;
  // Rebuilt through the smart constructor: an erased brand cannot be forged
  // at this authority boundary, and a non-integer / negative is rejected.
  return dagId === undefined || !isRetryAfterSeconds(seconds)
    ? undefined
    : frozenHostError({ kind: "circuit-open", dagId, retryAfterSeconds: retryAfterSeconds(seconds) });
};

const parseDagDisabled: KindParser<"dag-disabled"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "dagId", "reason"])) return undefined;
  const dagId = parseDagId(snapshot.dagId);
  return dagId === undefined || !isString(snapshot.reason)
    ? undefined
    : frozenHostError({ kind: "dag-disabled", dagId, reason: snapshot.reason });
};

const parseDagConcurrencyExceeded: KindParser<"dag-concurrency-exceeded"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "dagId"])) return undefined;
  const dagId = parseDagId(snapshot.dagId);
  return dagId === undefined
    ? undefined
    : frozenHostError({ kind: "dag-concurrency-exceeded", dagId });
};

const parseTimeout: KindParser<"timeout"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "dagId", "runId", "timeoutMs"])) return undefined;
  const dagId = parseDagId(snapshot.dagId);
  const runId = parseRunId(snapshot.runId);
  // Same grammar as the sibling `retryAfterSeconds` smart constructor: a
  // positive safe integer. A negative/zero/fractional `timeoutMs` is a hostile
  // snapshot, not a duration.
  return dagId === undefined || runId === undefined ||
      typeof snapshot.timeoutMs !== "number" || !Number.isSafeInteger(snapshot.timeoutMs) ||
      snapshot.timeoutMs <= 0
    ? undefined
    : frozenHostError({ kind: "timeout", dagId, runId, timeoutMs: snapshot.timeoutMs });
};

const parseSpendLedgerUnavailable: KindParser<"spend-ledger-unavailable"> = (snapshot) =>
  hasExactOwnStringKeys(snapshot, ["kind", "backend", "operation", "message"]) &&
      snapshot.backend === "file" &&
      (snapshot.operation === "create" || snapshot.operation === "read" || snapshot.operation === "add") &&
      isString(snapshot.message)
    ? frozenHostError({
        kind: "spend-ledger-unavailable",
        backend: "file",
        operation: snapshot.operation,
        message: snapshot.message,
      })
    : undefined;

const parseInputValidationFailed: KindParser<"input-validation-failed"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "dagId", "issues"])) return undefined;
  const dagId = parseDagId(snapshot.dagId);
  return dagId === undefined || !isIssueArray(snapshot.issues)
    ? undefined
    : frozenHostError({ kind: "input-validation-failed", dagId, issues: snapshot.issues });
};

const parseDagValidationFailed: KindParser<"dag-validation-failed"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "dagId", "reason", "message"])) return undefined;
  const dagId = parseDagId(snapshot.dagId);
  return dagId === undefined || !isString(snapshot.reason) || !isString(snapshot.message)
    ? undefined
    : frozenHostError({
        kind: "dag-validation-failed",
        dagId,
        reason: snapshot.reason,
        message: snapshot.message,
      });
};

const parseBodyParseFailed: KindParser<"body-parse-failed"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "dagId", "message"])) return undefined;
  const dagId = parseDagId(snapshot.dagId);
  return dagId === undefined || !isString(snapshot.message)
    ? undefined
    : frozenHostError({ kind: "body-parse-failed", dagId, message: snapshot.message });
};

const parseRunNotSuspended: KindParser<"run-not-suspended"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "runId", "status"])) return undefined;
  const runId = parseRunId(snapshot.runId);
  return runId === undefined || !isString(snapshot.status)
    ? undefined
    : frozenHostError({ kind: "run-not-suspended", runId, status: snapshot.status });
};

const parseForbidden: KindParser<"forbidden"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "dagId", "callerTeam", "dagTeam"])) return undefined;
  const dagId = parseDagId(snapshot.dagId);
  return dagId === undefined || !isString(snapshot.callerTeam) || !isString(snapshot.dagTeam)
    ? undefined
    : frozenHostError({
        kind: "forbidden",
        dagId,
        callerTeam: snapshot.callerTeam,
        dagTeam: snapshot.dagTeam,
      });
};

const parseTenantOverQuota: KindParser<"tenant-over-quota"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "tenant", "retryAfterSeconds"])) return undefined;
  const tenant = parseTenantId(snapshot.tenant);
  const seconds = snapshot.retryAfterSeconds;
  return tenant === undefined || !isRetryAfterSeconds(seconds)
    ? undefined
    : frozenHostError({
        kind: "tenant-over-quota",
        tenant,
        retryAfterSeconds: retryAfterSeconds(seconds),
      });
};

const parseWorkerUnavailable: KindParser<"worker-unavailable"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "tenant"])) return undefined;
  const tenant = parseTenantId(snapshot.tenant);
  return tenant === undefined
    ? undefined
    : frozenHostError({ kind: "worker-unavailable", tenant });
};

// ── capability-catalog-invalid / run-authority-refused parsers ───────────────

/** A typed array predicate: `Array.isArray` alone would widen `unknown` to `any[]`. */
const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

/** A closed string union as data: every member, keyed by and mapped to itself. */
type MemberTable<T extends string> = { readonly [K in T]: K };

/** A member of a closed union, answered with the table's own canonical literal, never the wire string. */
const memberOf = <T extends string>(members: MemberTable<T>) => {
  const table: Readonly<Record<string, T>> = members;
  return (value: unknown): T | undefined =>
    isString(value) && Object.hasOwn(table, value) ? table[value] : undefined;
};

/** Every item parsed, at least one; a fresh frozen array. */
const parseNonEmpty = <T>(
  value: unknown,
  parseItem: (item: unknown) => T | undefined,
): NonEmptyArray<T> | undefined => {
  if (!isUnknownArray(value)) return undefined;
  const parsed = value.map(parseItem);
  if (!parsed.every((item): item is T => item !== undefined)) return undefined;
  const [first, ...rest] = parsed;
  return first === undefined ? undefined : Object.freeze([first, ...rest]);
};

const parseNodeId = parseBranded(tryNodeId);

/** A refusal's audience: an Entra application (client) id, parsed by the one Entra GUID owner. */
const parseAudience = parseBranded(parseEntraClientId);

const catalogEntryFaultKindOf = memberOf<Exclude<CatalogFault["kind"], "catalog-not-a-record">>({
  "scope-malformed": "scope-malformed",
  "authority-missing": "authority-missing",
  "authority-unknown": "authority-unknown",
  "resource-missing": "resource-missing",
  "resource-unknown": "resource-unknown",
});

/** A catalog fault names its capability and nothing else (never a value); not-a-record names none. */
const parseCatalogFault = (value: unknown): CatalogFault | undefined => {
  if (!isRecord(value)) return undefined;
  if (value.kind === "catalog-not-a-record") {
    return hasExactOwnStringKeys(value, ["kind"]) ? Object.freeze({ kind: "catalog-not-a-record" }) : undefined;
  }
  const kind = catalogEntryFaultKindOf(value.kind);
  return kind !== undefined && hasExactOwnStringKeys(value, ["kind", "capability"]) && isString(value.capability)
    ? Object.freeze({ kind, capability: value.capability })
    : undefined;
};

const parseCapabilityCatalogInvalid: KindParser<"capability-catalog-invalid"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "faults"])) return undefined;
  const faults = parseNonEmpty(snapshot.faults, parseCatalogFault);
  return faults === undefined ? undefined : frozenHostError({ kind: "capability-catalog-invalid", faults });
};

// ── identity-config-invalid parser ───────────────────────────────────────────

/**
 * Re-narrow an agent client id a snapshot carries back to its brand: the value
 * was minted by planAuthorityLegs and only widened by the throwing seam.
 */
const restoreAgentClientId = (id: string): AgentClientId => id as AgentClientId;

/** At least one agent client id, every one a string; a fresh frozen array. */
const parseAgentClientIds = (value: unknown): NonEmptyArray<AgentClientId> | undefined =>
  parseNonEmpty(value, (item) => (isString(item) ? restoreAgentClientId(item) : undefined));

const isWholeSeconds = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

/** One identity fault, exact keys per kind; frozen. */
const parseIdentityFault = (value: unknown): IdentityConfigFault | undefined => {
  if (!isRecord(value)) return undefined;
  const exact = (...keys: readonly string[]): boolean => hasExactOwnStringKeys(value, ["kind", ...keys]);
  const fault: IdentityConfigFault | undefined = match(value.kind)
    .with(P.union("identity-model-missing", "blueprint-missing"), (kind) => (exact() ? { kind } : undefined))
    .with("identity-model-unknown", (kind) =>
      exact("value") && isString(value.value) ? { kind, value: value.value } : undefined)
    .with("blueprint-forbidden", (kind) =>
      exact("model") && value.model === "app-registration" ? { kind, model: "app-registration" as const } : undefined)
    .with("agent-identity-missing", (kind) => {
      const agentClientIds = exact("agentClientIds") ? parseAgentClientIds(value.agentClientIds) : undefined;
      return agentClientIds === undefined ? undefined : { kind, agentClientIds };
    })
    .with("agent-identity-orphan", (kind) => {
      const agentClientIds = exact("agentClientIds") ? parseNonEmpty(value.agentClientIds, (id) => (isString(id) ? id : undefined)) : undefined;
      return agentClientIds === undefined ? undefined : { kind, agentClientIds };
    })
    .with("agent-identity-shared", (kind) => {
      const agentClientIds = exact("entraClientId", "agentClientIds") ? parseAgentClientIds(value.agentClientIds) : undefined;
      return agentClientIds === undefined || !isString(value.entraClientId)
        ? undefined
        : { kind, entraClientId: value.entraClientId, agentClientIds };
    })
    .with("removed-key", (kind) =>
      exact("key", "replacement") && value.key === "ENTRA_CLIENT_ID" && isString(value.replacement)
        ? { kind, key: "ENTRA_CLIENT_ID" as const, replacement: value.replacement }
        : undefined)
    .with("custody-max-exceeds-run-ttl", (kind) =>
      exact("maxSec", "runTtlSec") && isWholeSeconds(value.maxSec) && isWholeSeconds(value.runTtlSec)
        ? { kind, maxSec: value.maxSec, runTtlSec: value.runTtlSec }
        : undefined)
    .otherwise(() => undefined);
  return fault === undefined ? undefined : Object.freeze(fault);
};

const parseIdentityConfigInvalid: KindParser<"identity-config-invalid"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "faults"])) return undefined;
  const faults = parseNonEmpty(snapshot.faults, parseIdentityFault);
  return faults === undefined ? undefined : frozenHostError({ kind: "identity-config-invalid", faults });
};

const parseRequirementRef = (value: unknown): RequirementRef | undefined => {
  if (!isRecord(value) || !hasExactOwnStringKeys(value, ["nodeId", "capability"])) return undefined;
  const nodeId = parseNodeId(value.nodeId);
  return nodeId === undefined || !isString(value.capability)
    ? undefined
    : Object.freeze({ nodeId, capability: value.capability });
};

const tokenInvalidReasonOf = memberOf<DelegatedTokenInvalidReason>({
  malformed: "malformed",
  signature: "signature",
  issuer: "issuer",
  tenant: "tenant",
  audience: "audience",
  client: "client",
  expired: "expired",
  "not-yet-valid": "not-yet-valid",
  "not-delegated": "not-delegated",
  scope: "scope",
  version: "version",
});

const notEstablishedReasonOf = memberOf<DelegationNotEstablishedReason>({
  refused: "refused",
  "federation-rejected": "federation-rejected",
  "grant-missing": "grant-missing",
  unreachable: "unreachable",
  unconfigured: "unconfigured",
  defect: "defect",
  "window-closed": "window-closed",
});

const unavailableKeyOf = memberOf<DelegationUnavailableKey>({
  ENTRA_TENANT_ID: "ENTRA_TENANT_ID",
  ENTRA_AGENT_IDENTITIES: "ENTRA_AGENT_IDENTITIES",
  DELEGATED_CUSTODY_KEYS: "DELEGATED_CUSTODY_KEYS",
  DELEGATED_CLIENT_APPS: "DELEGATED_CLIENT_APPS",
  DELEGATED_SCOPE: "DELEGATED_SCOPE",
});

const bindingFieldOf = memberOf<"oid" | "tid">({ oid: "oid", tid: "tid" });
const initiatorFieldOf = memberOf<"identity" | "oid" | "tid">({ identity: "identity", oid: "oid", tid: "tid" });

type RefusalKind = RunAuthorityRefusal["kind"];
type RefusalOf<K extends RefusalKind> = Extract<RunAuthorityRefusal, { readonly kind: K }>;
type RefusalParser<K extends RefusalKind> = (snapshot: Snapshot) => RefusalOf<K> | undefined;

const frozenRefusal = <R extends RunAuthorityRefusal>(refusal: R): R => Object.freeze(refusal);

/** A refusal whose only field is its kind: one frozen value answers every parse. */
const kindOnlyRefusal = <K extends RefusalKind>(refusal: RefusalOf<K>): RefusalParser<K> => {
  const frozen = frozenRefusal(refusal);
  return (snapshot) => (hasExactOwnStringKeys(snapshot, ["kind"]) ? frozen : undefined);
};

/** A refusal with one field drawn from a closed union. */
const oneFieldRefusal = <K extends RefusalKind, F extends string, V>(
  field: F,
  parseValue: (value: unknown) => V | undefined,
  build: (value: V) => RefusalOf<K>,
): RefusalParser<K> => (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", field])) return undefined;
  const value = parseValue(snapshot[field]);
  return value === undefined ? undefined : frozenRefusal(build(value));
};

const parseDelegatedCapabilityRequiresUser: RefusalParser<"delegated-capability-requires-user"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "nodeId", "capability"])) return undefined;
  const nodeId = parseNodeId(snapshot.nodeId);
  return nodeId === undefined || !isString(snapshot.capability)
    ? undefined
    : Object.freeze({ kind: "delegated-capability-requires-user", nodeId, capability: snapshot.capability });
};

const parseDelegatedTokenRequired: RefusalParser<"delegated-token-required"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "requirements", "audience"])) return undefined;
  const requirements = parseNonEmpty(snapshot.requirements, parseRequirementRef);
  const audience = parseAudience(snapshot.audience);
  return requirements === undefined || audience === undefined
    ? undefined
    : Object.freeze({ kind: "delegated-token-required", requirements, audience });
};

/** One parser per RunAuthorityRefusal kind; the mapped type makes the table total at compile time. */
const REFUSAL_PARSERS = Object.freeze({
  "capability-unknown": oneFieldRefusal(
    "capabilities",
    (value) => parseNonEmpty(value, parseRequirementRef),
    (capabilities) => ({ kind: "capability-unknown", capabilities }),
  ),
  "delegated-capability-requires-user": parseDelegatedCapabilityRequiresUser,
  "delegated-token-required": parseDelegatedTokenRequired,
  "delegated-token-invalid": oneFieldRefusal("reason", tokenInvalidReasonOf, (reason) => ({
    kind: "delegated-token-invalid",
    reason,
  })),
  "identity-binding-mismatch": oneFieldRefusal("field", bindingFieldOf, (field) => ({
    kind: "identity-binding-mismatch",
    field,
  })),
  "reauthorization-initiator-mismatch": oneFieldRefusal("field", initiatorFieldOf, (field) => ({
    kind: "reauthorization-initiator-mismatch",
    field,
  })),
  "reauthorization-window-closed": kindOnlyRefusal({ kind: "reauthorization-window-closed" }),
  "reauthorization-agent-unmapped": kindOnlyRefusal({ kind: "reauthorization-agent-unmapped" }),
  "reauthorization-token-required": oneFieldRefusal("audience", parseAudience, (audience) => ({
    kind: "reauthorization-token-required",
    audience,
  })),
  "delegated-token-unexpected": kindOnlyRefusal({ kind: "delegated-token-unexpected" }),
  "delegation-unconfigured": oneFieldRefusal(
    "missing",
    (value) => parseNonEmpty(value, unavailableKeyOf),
    (missing) => ({ kind: "delegation-unconfigured", missing }),
  ),
  "agent-client-unmapped": oneFieldRefusal("dagId", parseDagId, (dagId) => ({ kind: "agent-client-unmapped", dagId })),
  "delegation-not-established": oneFieldRefusal("reason", notEstablishedReasonOf, (reason) => ({
    kind: "delegation-not-established",
    reason,
  })),
} satisfies { readonly [K in RefusalKind]: RefusalParser<K> });

const refusalKindOf = (value: unknown): RefusalKind | undefined =>
  isString(value) && Object.hasOwn(REFUSAL_PARSERS, value) ? value as RefusalKind : undefined;

const parseRunAuthorityRefused: KindParser<"run-authority-refused"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "refusal"]) || !isRecord(snapshot.refusal)) return undefined;
  const kind = refusalKindOf(snapshot.refusal.kind);
  const refusal = kind === undefined ? undefined : REFUSAL_PARSERS[kind](snapshot.refusal);
  return refusal === undefined ? undefined : frozenHostError({ kind: "run-authority-refused", refusal });
};

/**
 * One parser per HostError kind. The mapped type makes the table total at
 * compile time: a new kind without a parser fails `tsc`. Each parser requires
 * the variant's exact own string-key set and rebuilds a fresh, deeply immutable
 * HostError from canonical fields.
 */
const HOST_ERROR_PARSERS = Object.freeze({
  "git-clone-failed": (snapshot) =>
    hasExactOwnStringKeys(snapshot, ["kind", "url", "message"]) &&
        isString(snapshot.url) && isString(snapshot.message)
      ? frozenHostError({ kind: "git-clone-failed", url: snapshot.url, message: snapshot.message })
      : undefined,
  "git-pull-failed": messageOnly((message) => ({ kind: "git-pull-failed", message })),
  "git-timeout": operationOnly((operation) => ({ kind: "git-timeout", operation })),
  "git-spawn-failed": (snapshot) =>
    hasExactOwnStringKeys(snapshot, ["kind", "operation", "message"]) &&
        isString(snapshot.operation) && isString(snapshot.message)
      ? frozenHostError({
          kind: "git-spawn-failed",
          operation: snapshot.operation,
          message: snapshot.message,
        })
      : undefined,
  "import-failed": parseImportFailed,
  "validation-failed": (snapshot) =>
    hasExactOwnStringKeys(snapshot, ["kind", "path", "issues"]) &&
        isString(snapshot.path) && isIssueArray(snapshot.issues)
      ? frozenHostError({ kind: "validation-failed", path: snapshot.path, issues: snapshot.issues })
      : undefined,
  "no-default-export": (snapshot) =>
    hasExactOwnStringKeys(snapshot, ["kind", "path"]) && isString(snapshot.path)
      ? frozenHostError({ kind: "no-default-export", path: snapshot.path })
      : undefined,
  "dag-not-found": parseDagNotFound,
  "dag-disabled": parseDagDisabled,
  "circuit-open": parseCircuitOpen,
  "global-concurrency-exceeded": (snapshot) =>
    hasExactOwnStringKeys(snapshot, ["kind"])
      ? frozenHostError({ kind: "global-concurrency-exceeded" })
      : undefined,
  "dag-concurrency-exceeded": parseDagConcurrencyExceeded,
  timeout: parseTimeout,
  "redis-unavailable": operationOnly((operation) => ({ kind: "redis-unavailable", operation })),
  "spend-ledger-unavailable": parseSpendLedgerUnavailable,
  "bun-install-failed": messageOnly((message) => ({ kind: "bun-install-failed", message })),
  "config-invalid": messageOnly((message) => ({ kind: "config-invalid", message })),
  "tenant-config-invalid": messageOnly((message) => ({ kind: "tenant-config-invalid", message })),
  "input-validation-failed": parseInputValidationFailed,
  "dag-validation-failed": parseDagValidationFailed,
  "body-parse-failed": parseBodyParseFailed,
  "discovery-failed": (snapshot) =>
    hasExactOwnStringKeys(snapshot, ["kind", "dagsRoot", "message"]) &&
        isString(snapshot.dagsRoot) && isString(snapshot.message)
      ? frozenHostError({
          kind: "discovery-failed",
          dagsRoot: snapshot.dagsRoot,
          message: snapshot.message,
        })
      : undefined,
  "async-result-expired": runIdOnly((runId) => ({ kind: "async-result-expired", runId })),
  "run-not-found": runIdOnly((runId) => ({ kind: "run-not-found", runId })),
  "run-lease-lost": runIdOnly((runId) => ({ kind: "run-lease-lost", runId })),
  "run-not-suspended": parseRunNotSuspended,
  "run-not-awaiting-reauthorization": runIdOnly((runId) => ({ kind: "run-not-awaiting-reauthorization", runId })),
  "notification-failed": operationOnly((operation) => ({ kind: "notification-failed", operation })),
  unauthorized: (snapshot) =>
    hasExactOwnStringKeys(snapshot, ["kind", "reason"]) && isString(snapshot.reason)
      ? frozenHostError({ kind: "unauthorized", reason: snapshot.reason })
      : undefined,
  forbidden: parseForbidden,
  "team-already-exists": teamOnly((team) => ({ kind: "team-already-exists", team })),
  "team-not-found": teamOnly((team) => ({ kind: "team-not-found", team })),
  "tenant-unknown": (snapshot) =>
    hasExactOwnStringKeys(snapshot, ["kind"]) ? frozenHostError({ kind: "tenant-unknown" }) : undefined,
  "tenant-over-quota": parseTenantOverQuota,
  "worker-unavailable": parseWorkerUnavailable,
  "internal-invariant-violated": (snapshot) =>
    hasExactOwnStringKeys(snapshot, ["kind", "message", "context"]) &&
        isString(snapshot.message) && isRecord(snapshot.context)
      ? frozenHostError({
          kind: "internal-invariant-violated",
          message: snapshot.message,
          context: snapshot.context,
        })
      : undefined,
  "fs-purge-failed": messageOnly((message) => ({ kind: "fs-purge-failed", message })),
  "capability-catalog-invalid": parseCapabilityCatalogInvalid,
  "identity-config-invalid": parseIdentityConfigInvalid,
  "run-authority-refused": parseRunAuthorityRefused,
} satisfies { readonly [K in HostErrorKind]: KindParser<K> });

/**
 * Total parser for errors crossing the throwing HTTP seam. It snapshots each
 * source field once, dispatches on the (membership-checked) kind to that
 * variant's parser, and reconstructs a fresh deeply immutable HostError from
 * canonical fields. Branded values are rebuilt through their smart
 * constructors, so erased brands cannot be forged at this authority boundary.
 */
export const parseHostError = (value: unknown): HostError | undefined => {
  const snapshotted = snapshotUnknown(value);
  if (!snapshotted.ok || !isRecord(snapshotted.value)) return undefined;
  const snapshot = snapshotted.value;
  if (!isString(snapshot.kind)) return undefined;
  const kind = hostErrorKindOf(snapshot.kind);
  return kind === undefined ? undefined : HOST_ERROR_PARSERS[kind](snapshot);
};

/**
 * Each run-authority refusal's HTTP status (CT-1), typed against the
 * contract's RunAuthorityRefusalHttpStatus: a wrong, missing or stale row
 * fails to compile. Rows are grouped by status.
 */
const RUN_AUTHORITY_REFUSAL_STATUS: RunAuthorityRefusalHttpStatus = Object.freeze({
  "delegated-token-unexpected": 400,
  "delegated-token-required": 401,
  "delegated-token-invalid": 401,
  "reauthorization-token-required": 401,
  "delegated-capability-requires-user": 403,
  "identity-binding-mismatch": 403,
  "reauthorization-initiator-mismatch": 403,
  "reauthorization-window-closed": 410,
  "capability-unknown": 503,
  "reauthorization-agent-unmapped": 503,
  "delegation-unconfigured": 503,
  "agent-client-unmapped": 503,
  "delegation-not-established": Object.freeze({
    refused: 403,
    "grant-missing": 403,
    defect: 500,
    "federation-rejected": 502,
    unreachable: 503,
    unconfigured: 503,
    "window-closed": 503,
  }),
});

const runAuthorityRefusalStatus = (refusal: RunAuthorityRefusal): RunAuthorityRefusalStatus =>
  refusal.kind === "delegation-not-established"
    ? RUN_AUTHORITY_REFUSAL_STATUS[refusal.kind][refusal.reason]
    : RUN_AUTHORITY_REFUSAL_STATUS[refusal.kind];

/**
 * Maps each HostError kind to its corresponding HTTP status code.
 */
export const httpStatusFor = (error: HostError): number =>
  match(error)
    // tenant-unknown → 404 (FR-040, US3). 404 is chosen over 401 deliberately:
    // a not-found response does NOT confirm the tenant exists, so a caller can
    // never distinguish "no such tenant" from "not authorized for it" and so
    // cannot probe other tenants' existence/state. (Spec allows 404 OR 401; the
    // non-leakage requirement makes 404 the safer of the two.)
    .with(
      { kind: P.union("dag-not-found", "run-not-found", "team-not-found", "tenant-unknown") },
      () => 404,
    )
    .with(
      {
        kind: P.union(
          "input-validation-failed",
          "validation-failed",
          "dag-validation-failed",
          "body-parse-failed",
          "tenant-config-invalid",
        ),
      },
      () => 400,
    )
    // tenant-over-quota → 429 (SC-012). Retry-After comes from the error's own
    // `retryAfterSeconds` (see `retryAfterSecondsFor` below).
    .with(
      { kind: P.union("global-concurrency-exceeded", "dag-concurrency-exceeded", "tenant-over-quota") },
      () => 429,
    )
    .with({ kind: "timeout" }, () => 408)
    // worker-unavailable → 503 (SC-012, AD-8). Contained to this tenant.
    .with(
      { kind: P.union("dag-disabled", "circuit-open", "redis-unavailable", "run-lease-lost", "worker-unavailable") },
      () => 503,
    )
    .with(
      {
        kind: P.union(
          "spend-ledger-unavailable",
          "git-clone-failed",
          "git-pull-failed",
          "git-timeout",
          "git-spawn-failed",
          "import-failed",
          "no-default-export",
          "bun-install-failed",
          "config-invalid",
          "discovery-failed",
          "internal-invariant-violated",
          "fs-purge-failed",
          "capability-catalog-invalid",
          "identity-config-invalid",
        ),
      },
      () => 500,
    )
    .with({ kind: "async-result-expired" }, () => 410)
    .with({ kind: P.union("run-not-suspended", "run-not-awaiting-reauthorization", "team-already-exists") }, () => 409)
    .with({ kind: "notification-failed" }, () => 502)
    .with({ kind: "unauthorized" }, () => 401)
    .with({ kind: "forbidden" }, () => 403)
    .with({ kind: "run-authority-refused" }, (e) => runAuthorityRefusalStatus(e.refusal))
    .exhaustive();

/** The delegated-token header a refusal names; typed by the contract, so it cannot drift from the parser's. */
const DELEGATED_AUTHORIZATION_HEADER: DelegatedAuthorizationHeaderName = "X-Fugue-Delegated-Authorization";

/** One catalog fault, naming its capability and never a value, with what the entry must declare. */
const describeCatalogFault = (fault: CatalogFault): string =>
  match(fault)
    .with({ kind: "catalog-not-a-record" }, () => "the catalog is not a record of capability definitions")
    .with({ kind: "scope-malformed" }, (f) => `'${f.capability}' is not a <namespace>:<operation> capability name`)
    .with({ kind: "authority-missing" }, (f) => `'${f.capability}' declares no authority mode (app or delegated)`)
    .with({ kind: "authority-unknown" }, (f) => `'${f.capability}' declares an authority mode other than app or delegated`)
    .with({ kind: "resource-missing" }, (f) => `'${f.capability}' declares no resource (graph or dynamics)`)
    .with({ kind: "resource-unknown" }, (f) => `'${f.capability}' declares a resource other than graph or dynamics`)
    .exhaustive();

const quotedList = (ids: readonly string[]): string => ids.map((id) => `'${id}'`).join(", ");

/** One identity fault, naming the key an operator sets and every offender, never a secret. */
const describeIdentityFault = (fault: IdentityConfigFault): string =>
  match(fault)
    .with({ kind: "removed-key" }, (f) => `${f.key} was removed: ${f.replacement}`)
    .with({ kind: "identity-model-missing" }, () =>
      "ENTRA_IDENTITY_MODEL is not set: declare agent-id or app-registration (there is no default)")
    .with({ kind: "identity-model-unknown" }, (f) =>
      `ENTRA_IDENTITY_MODEL '${f.value}' is unknown: declare agent-id or app-registration`)
    .with({ kind: "blueprint-missing" }, () => "the agent-id model requires ENTRA_BLUEPRINT_CLIENT_ID")
    .with({ kind: "blueprint-forbidden" }, (f) => `the ${f.model} model takes no ENTRA_BLUEPRINT_CLIENT_ID: unset it`)
    .with({ kind: "agent-identity-missing" }, (f) =>
      `mapped agent client(s) ${quotedList(f.agentClientIds)} have no Entra identity in ENTRA_AGENT_IDENTITIES`)
    .with({ kind: "agent-identity-orphan" }, (f) =>
      `ENTRA_AGENT_IDENTITIES names agent client(s) ${quotedList(f.agentClientIds)} that no DAG maps in AGENT_CLIENT_MAP`)
    .with({ kind: "agent-identity-shared" }, (f) =>
      `Entra identity '${f.entraClientId}' is shared by agent clients ${quotedList(f.agentClientIds)}: each needs its own`)
    .with({ kind: "custody-max-exceeds-run-ttl" }, (f) =>
      `DELEGATED_CUSTODY_MAX_SEC ${f.maxSec} exceeds HITL_RUN_TTL_SEC ${f.runTtlSec}`)
    .exhaustive();

const describeRequirements = (requirements: NonEmptyArray<RequirementRef>): string =>
  requirements.map((r) => `node '${r.nodeId}' requires '${r.capability}'`).join(", ");

/** One refusal, naming only checks, keys, fields, nodes, capabilities and the audience: never a claim value. */
const describeRunAuthorityRefusal = (refusal: RunAuthorityRefusal): string =>
  match(refusal)
    .with({ kind: "capability-unknown" }, (r) =>
      `the DAG requires capabilities this host's catalog does not declare: ${describeRequirements(r.capabilities)}`)
    .with({ kind: "delegated-capability-requires-user" }, (r) =>
      `node '${r.nodeId}' requires the delegated capability '${r.capability}', which only a user-initiated run holds`)
    .with({ kind: "delegated-token-required" }, (r) =>
      `a delegated user token for audience '${r.audience}' is required in the ${DELEGATED_AUTHORIZATION_HEADER} header (${describeRequirements(r.requirements)})`)
    .with({ kind: "delegated-token-invalid" }, (r) => `the delegated user token failed the '${r.reason}' check`)
    .with({ kind: "identity-binding-mismatch" }, (r) =>
      `the delegated user token's '${r.field}' does not match the authenticated user`)
    .with({ kind: "reauthorization-initiator-mismatch" }, (r) =>
      `only the run's initiator may re-authorize it: the presenter's '${r.field}' differs`)
    .with({ kind: "reauthorization-window-closed" }, () => "the run's re-authorization window has closed")
    .with({ kind: "reauthorization-agent-unmapped" }, () => "the run's agent no longer has an Entra identity")
    .with({ kind: "reauthorization-token-required" }, (r) =>
      `re-authorization requires a delegated user token for audience '${r.audience}' in the ${DELEGATED_AUTHORIZATION_HEADER} header`)
    .with({ kind: "delegated-token-unexpected" }, () =>
      `this run requires no delegation: send no ${DELEGATED_AUTHORIZATION_HEADER} header`)
    .with({ kind: "delegation-unconfigured" }, (r) => `delegation is not configured on this host: ${r.missing.join(", ")} unset`)
    .with({ kind: "agent-client-unmapped" }, (r) => `DAG '${r.dagId}' has no agent client mapping`)
    .with({ kind: "delegation-not-established" }, (r) => `delegated authority could not be established: '${r.reason}'`)
    .exhaustive();

/**
 * Human-readable single-line summary of a HostError. Exhaustive —
 * adding a new `kind` without a case here is a compile error via
 * ts-pattern's `.exhaustive()`.
 */
export const formatHostError = (error: HostError): string =>
  match(error)
    .with({ kind: "git-clone-failed" }, (e) => `git clone failed for '${e.url}': ${e.message}`)
    .with({ kind: "git-pull-failed" }, (e) => `git pull failed: ${e.message}`)
    .with({ kind: "git-timeout" }, (e) => `git operation '${e.operation}' timed out`)
    .with({ kind: "git-spawn-failed" }, (e) => `git spawn failed for '${e.operation}': ${e.message}`)
    .with({ kind: "import-failed" }, (e) => `import failed for '${e.path}': ${e.message}`)
    .with({ kind: "validation-failed" }, (e) => `validation failed for '${e.path}': ${e.issues.length} issue(s)`)
    .with({ kind: "no-default-export" }, (e) => `no default export found in '${e.path}'`)
    .with({ kind: "dag-not-found" }, (e) => `DAG '${e.dagId}' not found (available: ${e.available.join(", ") || "none"})`)
    .with({ kind: "dag-disabled" }, (e) => `DAG '${e.dagId}' is disabled: ${e.reason}`)
    .with({ kind: "circuit-open" }, (e) =>
      `circuit breaker open for DAG '${e.dagId}'; retry after ${e.retryAfterSeconds}s`)
    .with({ kind: "global-concurrency-exceeded" }, () => `global concurrency limit exceeded`)
    .with({ kind: "dag-concurrency-exceeded" }, (e) => `concurrency limit exceeded for DAG '${e.dagId}'`)
    .with({ kind: "timeout" }, (e) => `DAG '${e.dagId}' run '${e.runId}' timed out after ${e.timeoutMs}ms`)
    .with({ kind: "redis-unavailable" }, (e) => `Redis unavailable during '${e.operation}'`)
    .with(
      { kind: "spend-ledger-unavailable" },
      (e) => `file spend ledger unavailable during '${e.operation}': ${e.message}`,
    )
    .with({ kind: "bun-install-failed" }, (e) => `bun install failed: ${e.message}`)
    .with({ kind: "config-invalid" }, (e) => `host configuration invalid: ${e.message}`)
    .with({ kind: "tenant-config-invalid" }, (e) => `tenant configuration invalid: ${e.message}`)
    .with({ kind: "input-validation-failed" }, (e) => `input validation failed for DAG '${e.dagId}': ${e.issues.length} issue(s)`)
    .with({ kind: "dag-validation-failed" }, (e) => `DAG registration validation failed for '${e.dagId}': ${e.reason}`)
    .with({ kind: "body-parse-failed" }, (e) => `request body parse failed for DAG '${e.dagId}': ${e.message}`)
    .with({ kind: "discovery-failed" }, (e) => `DAG discovery failed for '${e.dagsRoot}': ${e.message}`)
    .with({ kind: "async-result-expired" }, (e) => `async result for run '${e.runId}' has expired`)
    .with({ kind: "run-not-found" }, (e) => `run '${e.runId}' not found`)
    .with({ kind: "run-lease-lost" }, (e) => `run '${e.runId}' lease ownership was lost`)
    .with({ kind: "run-not-suspended" }, (e) => `run '${e.runId}' is '${e.status}', not awaiting human review`)
    .with({ kind: "run-not-awaiting-reauthorization" }, (e) => `run '${e.runId}' is not awaiting re-authorization`)
    .with({ kind: "notification-failed" }, (e) => `review notification failed during '${e.operation}'`)
    .with({ kind: "unauthorized" }, (e) => `unauthorized: ${e.reason}`)
    .with({ kind: "forbidden" }, (e) => `token for team '${e.callerTeam}' cannot access DAG '${e.dagId}' (owned by '${e.dagTeam}')`)
    .with({ kind: "team-already-exists" }, (e) => `team '${e.team}' already has a token`)
    .with({ kind: "team-not-found" }, (e) => `team '${e.team}' not found`)
    // NON-LEAKING (FR-040): the message is a fixed, tenant-agnostic string. It
    // names no tenant id and is identical whether the tenant does not exist or
    // the caller is simply not authorized for it — so the client-facing message
    // can never reveal another tenant's existence/state.
    .with({ kind: "tenant-unknown" }, () => `tenant not found`)
    // Names only the caller's OWN tenant (FR-041): never another tenant's id.
    .with({ kind: "tenant-over-quota" }, (e) => `tenant '${e.tenant}' is over quota; retry after ${e.retryAfterSeconds}s`)
    .with({ kind: "worker-unavailable" }, (e) => `worker for tenant '${e.tenant}' is unavailable`)
    .with({ kind: "internal-invariant-violated" }, (e) => `internal invariant violated: ${e.message}`)
    .with({ kind: "fs-purge-failed" }, (e) => `filesystem purge failed: ${e.message}`)
    .with({ kind: "capability-catalog-invalid" }, (e) =>
      `capability catalog invalid: ${e.faults.map(describeCatalogFault).join("; ")}`)
    .with({ kind: "identity-config-invalid" }, (e) =>
      `identity configuration invalid: ${e.faults.map(describeIdentityFault).join("; ")}`)
    .with({ kind: "run-authority-refused" }, (e) => `run authority refused: ${describeRunAuthorityRefusal(e.refusal)}`)
    .exhaustive();

// ── Smart Constructors ─────────────────────────────────────────────────────

export const redisUnavailable = (operation: string): HostError =>
  frozenHostError({ kind: "redis-unavailable", operation });
export const spendLedgerUnavailable = (
  operation: "create" | "read" | "add",
  message: string,
): HostError => frozenHostError({
  kind: "spend-ledger-unavailable",
  backend: "file",
  operation,
  message,
});
/** Producer of `fs-purge-failed` — a local filesystem fault during grace-window mount reclamation (NOT a Redis outage). */
export const fsPurgeFailed = (message: string): HostError =>
  frozenHostError({ kind: "fs-purge-failed", message });
export const teamAlreadyExists = (team: string): HostError =>
  frozenHostError({ kind: "team-already-exists", team });
const UNSNAPSHOTABLE_INVARIANT_CONTEXT: Readonly<Record<string, unknown>> =
  Object.freeze({ contextSnapshot: "unavailable" });

const snapshotInvariantContext = (
  context: Record<string, unknown>,
): Record<string, unknown> => {
  const snapshot = snapshotUnknown(context);
  return snapshot.ok && isRecord(snapshot.value)
    ? snapshot.value
    : UNSNAPSHOTABLE_INVARIANT_CONTEXT;
};

export const internalInvariantViolated = (
  message: string,
  context: Record<string, unknown>,
): HostError => frozenHostError({
  kind: "internal-invariant-violated",
  message,
  context: snapshotInvariantContext(context),
});

/**
 * Producer of `tenant-config-invalid` (400). The single seam where a client-
 * supplied register/reconfigure body is rejected as a CALLER error (vs a host
 * config-load fault). Keeps the 4xx boundary translation greppable.
 */
export const tenantConfigInvalid = (message: string): HostError =>
  frozenHostError({ kind: "tenant-config-invalid", message });

// ── Multi-tenant supervisor smart constructors (AD-10) ───────────────────────

/**
 * The single producer of `tenant-unknown`. Takes NO arguments by design — the
 * error carries no tenant id and no discriminating field, so "no such tenant"
 * and "not authorized for it" are structurally indistinguishable to the caller
 * (FR-040, non-leakage). Using a constructor (not an inline literal) keeps the
 * boundary's fail-closed return a single, greppable seam.
 */
export const tenantUnknown = (): HostError => frozenHostError({ kind: "tenant-unknown" });

/**
 * Producer of `tenant-over-quota` (SC-012). The tenant whose OWN ceiling was
 * hit and the backoff to advertise are both carried on the error — the
 * Retry-After header is derived from `retryAfterSeconds`, not hardcoded.
 */
export const tenantOverQuota = (
  tenant: TenantId,
  rawRetryAfterSeconds: number,
): HostError => frozenHostError({
  kind: "tenant-over-quota",
  tenant,
  retryAfterSeconds: retryAfterSeconds(rawRetryAfterSeconds),
});

/**
 * Producer of `circuit-open`. `cooldownMs` is the breaker's configured reset
 * window; Retry-After is whole seconds, so round UP (never advertise a shorter
 * wait than the breaker will actually enforce) with a 1s floor so a sub-second
 * cooldown still tells the client to wait rather than retry instantly.
 */
export const circuitOpen = (dagId: DagId, cooldownMs: number): HostError =>
  frozenHostError({
    kind: "circuit-open",
    dagId,
    retryAfterSeconds: retryAfterSeconds(Math.max(1, Math.ceil(cooldownMs / 1000))),
  });

/** Producer of `worker-unavailable` (SC-012, AD-8) for THIS tenant only. */
export const workerUnavailable = (tenant: TenantId): HostError =>
  frozenHostError({ kind: "worker-unavailable", tenant });

/** One row of the Retry-After policy: a constant, or a value read off the error. */
type RetryAfterPolicy = number | undefined | ((error: HostError) => number | undefined);

const RETRY_AFTER_POLICY = Object.freeze({
  "git-clone-failed": undefined,
  "git-pull-failed": undefined,
  "git-timeout": undefined,
  "git-spawn-failed": undefined,
  "import-failed": undefined,
  "validation-failed": undefined,
  "no-default-export": undefined,
  "dag-not-found": undefined,
  "dag-disabled": undefined,
  "circuit-open": (error: HostError) =>
    error.kind === "circuit-open" ? error.retryAfterSeconds : undefined,
  "global-concurrency-exceeded": 5,
  "dag-concurrency-exceeded": 5,
  timeout: undefined,
  "redis-unavailable": undefined,
  "spend-ledger-unavailable": undefined,
  "bun-install-failed": undefined,
  "config-invalid": undefined,
  "tenant-config-invalid": undefined,
  "input-validation-failed": undefined,
  "dag-validation-failed": undefined,
  "body-parse-failed": undefined,
  "discovery-failed": undefined,
  "async-result-expired": undefined,
  "run-not-found": undefined,
  "run-lease-lost": undefined,
  "run-not-suspended": undefined,
  "run-not-awaiting-reauthorization": undefined,
  "notification-failed": undefined,
  unauthorized: undefined,
  forbidden: undefined,
  "team-already-exists": undefined,
  "team-not-found": undefined,
  "tenant-unknown": undefined,
  "tenant-over-quota": (error: HostError) =>
    error.kind === "tenant-over-quota" ? error.retryAfterSeconds : undefined,
  "worker-unavailable": 5,
  "internal-invariant-violated": undefined,
  "fs-purge-failed": undefined,
  "capability-catalog-invalid": undefined,
  "identity-config-invalid": undefined,
  "run-authority-refused": undefined,
} satisfies Record<HostErrorKind, RetryAfterPolicy>);

/**
 * The Retry-After (seconds) a HostError advertises, if any. Centralizes the
 * "which errors are retriable, and after how long" decision so the HTTP layer
 * (error-handler middleware, supervisor) reads it from ONE authoritative place
 * instead of pattern-matching kinds itself. Returns `undefined` for errors
 * that carry no backoff signal.
 *
 * `tenant-over-quota` advertises its own per-tenant `retryAfterSeconds`. The
 * coarse concurrency limits and `worker-unavailable` keep a fixed 5s (the
 * established behaviour in the error-handler middleware), surfaced here so the
 * value lives in ONE place — both the live error-handler middleware AND
 * `classifyHostError` read it from here, so a 503 worker-unavailable advertises
 * the SAME Retry-After through every path (no divergent hardcoded sources).
 */
export const retryAfterSecondsFor = (error: HostError): number | undefined => {
  const policy = RETRY_AFTER_POLICY[error.kind];
  return typeof policy === "function" ? policy(error) : policy;
};

/**
 * What a HostError may disclose to the caller.
 *
 * `server-fault` carries BOTH the generic text the client gets and the
 * `detail` the shell must log and must NOT send; `client-safe` carries the
 * curated caller-facing message. Splitting the two makes "did this response
 * leak internal state" a type-level question rather than a per-handler habit.
 */
export type HostErrorDisclosure =
  | { readonly kind: "client-safe"; readonly status: number; readonly message: string }
  | {
      readonly kind: "server-fault";
      readonly status: number;
      readonly message: string;
      readonly detail: string;
    };

/** The generic text a `redacted` HostError shows the caller at a 5xx status. */
export const GENERIC_SERVER_FAULT_MESSAGE = "An unexpected error occurred";

/**
 * How each kind discloses itself at a 5xx status, one explicit row per kind:
 * a new kind fails `tsc` until it chooses.
 *
 * - `redacted`: the caller sees `GENERIC_SERVER_FAULT_MESSAGE`; the formatted
 *   line travels as `detail`, for the server-side log alone. A kind that never
 *   answers 5xx is `redacted` too, the safe treatment should it ever do so.
 * - `curated`: the formatted line is the message at every status.
 *   `run-authority-refused` alone (CT-1): a refusal names only checks, keys,
 *   fields, nodes, capabilities and the audience, so a 503
 *   `capability-unknown` or a 500 `delegation-not-established{defect}` keeps
 *   its precise message like a 4xx refusal does.
 */
export const SERVER_STATUS_DISCLOSURE = Object.freeze({
  "git-clone-failed": "redacted",
  "git-pull-failed": "redacted",
  "git-timeout": "redacted",
  "git-spawn-failed": "redacted",
  "import-failed": "redacted",
  "validation-failed": "redacted",
  "no-default-export": "redacted",
  "dag-not-found": "redacted",
  "dag-disabled": "redacted",
  "circuit-open": "redacted",
  "global-concurrency-exceeded": "redacted",
  "dag-concurrency-exceeded": "redacted",
  timeout: "redacted",
  "redis-unavailable": "redacted",
  "spend-ledger-unavailable": "redacted",
  "bun-install-failed": "redacted",
  "config-invalid": "redacted",
  "tenant-config-invalid": "redacted",
  "input-validation-failed": "redacted",
  "dag-validation-failed": "redacted",
  "body-parse-failed": "redacted",
  "discovery-failed": "redacted",
  "async-result-expired": "redacted",
  "run-not-found": "redacted",
  "run-lease-lost": "redacted",
  "run-not-suspended": "redacted",
  "run-not-awaiting-reauthorization": "redacted",
  "notification-failed": "redacted",
  unauthorized: "redacted",
  forbidden: "redacted",
  "team-already-exists": "redacted",
  "team-not-found": "redacted",
  "tenant-unknown": "redacted",
  "tenant-over-quota": "redacted",
  "worker-unavailable": "redacted",
  "internal-invariant-violated": "redacted",
  "fs-purge-failed": "redacted",
  "capability-catalog-invalid": "redacted",
  "identity-config-invalid": "redacted",
  "run-authority-refused": "curated",
} satisfies Record<HostErrorKind, "redacted" | "curated">);

/**
 * THE 4xx/5xx disclosure decision, owned by the domain so every HTTP surface
 * reads one authority instead of re-deciding per handler.
 *
 * SECURITY (information disclosure — OWASP A09/A05):
 *   - 5xx-class HostErrors (worker-unavailable 503, internal-invariant-violated
 *     500, git/import/config/etc 500) are SERVER faults. Their `formatHostError`
 *     text can interpolate raw internal state — `internal-invariant-violated`
 *     splices `e.message`, and the markTenant invariant carries a forged id in
 *     `context`. They therefore disclose only a GENERIC message; the detailed
 *     text travels as `detail`, for the server-side log alone.
 *   - 4xx-class HostErrors are deliberate, caller-facing outcomes whose messages
 *     are already curated to be safe (tenant-unknown is tenant-agnostic;
 *     tenant-over-quota names only the caller's OWN tenant; validation echoes the
 *     caller's own input). They keep their precise messages.
 *
 *   - Which kinds keep their curated line at a 5xx is `SERVER_STATUS_DISCLOSURE`,
 *     one explicit row per kind.
 *
 * This lived inside the error-handler middleware, which meant the HITL branch of
 * the run-dag handler — the one path that renders a HostError without passing
 * through that middleware — rendered 5xx text verbatim to the client.
 */
export const discloseHostError = (error: HostError): HostErrorDisclosure => {
  const status = httpStatusFor(error);
  const formatted = formatHostError(error);
  return status >= 500 && SERVER_STATUS_DISCLOSURE[error.kind] === "redacted"
    ? { kind: "server-fault", status, message: GENERIC_SERVER_FAULT_MESSAGE, detail: formatted }
    : { kind: "client-safe", status, message: formatted };
};
