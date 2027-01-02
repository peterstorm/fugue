/**
 * Port types for every infrastructure adapter, grouped by subsystem. Fallible
 * operations return `Result<T, HostError>`. Outside `domain/` because ports
 * describe external systems; both domain and adapters import from here.
 */

import type {
  Result,
  DagId,
  GitSha,
  LlmClient,
  LlmPricingModel,
  Tracer,
  Observer,
  PromptAccess,
  RunId,
  Spend,
} from "@fuguejs/framework";
import type { CapabilityHandle } from "@fuguejs/framework";
import type { HostError } from "./domain/host-error.js";
import type { DagRegistration } from "./domain/dag-registration.js";
import type { ContentFilter } from "@fuguejs/framework";
import type { TeamTokenShaped, TokenGrant } from "./domain/auth.js";
import type { Tenant } from "./domain/tenant.js";
import type { DigestCensus, TokenDigest, TokenDigestPosture } from "./domain/token-digest.js";

export type LogPort = {
  readonly info: (msg: string, data?: Record<string, unknown>) => void;
  readonly warn: (msg: string, data?: Record<string, unknown>) => void;
  readonly error: (msg: string, data?: Record<string, unknown>) => void;
}

export type Clock = () => number;

export type LoadResult = {
  readonly id: DagId;
  readonly registration: DagRegistration;
  readonly modulePath: string;
  /** Templates from the sibling prompts/ directory (empty if none). */
  readonly prompts: ReadonlyMap<string, string>;
  /** From a sibling fugue.yaml; overrides the path-derived team. */
  readonly team?: string | undefined;
  /** From a sibling fugue.yaml; surfaced as DAG metadata. */
  readonly owner?: string | undefined;
}

export type LoadError = {
  readonly path: string;
  readonly error: HostError;
}

export type BulkLoadResult = {
  readonly loaded: readonly LoadResult[];
  readonly errors: readonly LoadError[];
}

export type ModuleLoaderPort = {
  readonly loadDagModule: (
    modulePath: string,
    sha: GitSha,
  ) => Promise<Result<LoadResult, HostError>>;

  readonly discoverDagPaths: (dagsRoot: string) => Promise<Result<string[], HostError>>;

  readonly loadAll: (
    dagsRoot: string,
    sha: GitSha,
  ) => Promise<BulkLoadResult>;
}

export type GitPort = {
  readonly clone: (
    url: string,
    target: string,
    opts?: { branch?: string; depth?: number },
  ) => Promise<Result<void, HostError>>;

  readonly pull: (repoPath: string) => Promise<Result<void, HostError>>;

  readonly currentSha: (repoPath: string) => Promise<Result<GitSha, HostError>>;

  readonly hasLockfileChanged: (
    repoPath: string,
    fromSha: string,
    toSha: string,
  ) => Promise<Result<boolean, HostError>>;

  readonly install: (repoPath: string) => Promise<Result<void, HostError>>;
}

/** Mutually exclusive Redis expiry units for atomic write operations. */
export type RedisExpiry =
  | { readonly expiresInSec: number; readonly expiresInMs?: never }
  | { readonly expiresInMs: number; readonly expiresInSec?: never };

/**
 * Committed in one optimistic transaction against one hash key, so split-key
 * marker/value races are unrepresentable to the caller.
 */
export type RedisSpendAppend = {
  readonly key: string;
  readonly delta: Spend;
  readonly ttlSec: number;
};

/** Renews the expiry of one run's spend hash. */
export type RedisSpendRetention = Pick<RedisSpendAppend, "key" | "ttlSec">;

export type RedisValueGuard = {
  readonly key: string;
  readonly expectedValue: string;
};

/**
 * A SET with no expiry, for records that never expire (the team-token store,
 * ADR-0113). The `never` fields keep `opts.expiresInSec` well-typed and undefined.
 */
export type RedisPersistent = {
  readonly persist: true;
  readonly expiresInSec?: never;
  readonly expiresInMs?: never;
};

export type RedisGuardedWrite = {
  readonly key: string;
  readonly value: string;
  readonly opts: RedisExpiry | RedisPersistent;
};

export type RedisPort = {
  readonly get: (key: string) => Promise<Result<string | null, HostError>>;
  readonly set: (key: string, value: string, opts?: { expiresInSec?: number }) => Promise<Result<string | null, HostError>>;
  /** Atomically delete one or more keys with a single Redis DEL command. */
  readonly del: (key: string, ...additionalKeys: readonly string[]) => Promise<Result<number, HostError>>;
  /**
   * One batch plus the next cursor; "0" signals completion.
   *
   * Security: enumeration is not reliably scoped by a per-tenant key-pattern ACL,
   * so it is denied on the worker ACL (`supervisor/secrets/redis-acl.ts`) and only
   * the supervisor/admin connection may call it. Tenant-scoped adapters use an
   * index set + `sMembers` instead. `KEYS` is deliberately not exposed.
   */
  readonly scan: (pattern: string, cursor?: string) => Promise<Result<{ cursor: string; keys: string[] }, HostError>>;
  /** `SADD`; returns the count added. Backs tenant-scoped index sets read with `sMembers`. */
  readonly sAdd: (key: string, member: string) => Promise<Result<number, HostError>>;
  /** `SREM`; returns the count removed. Idempotent. */
  readonly sRem: (key: string, member: string) => Promise<Result<number, HostError>>;
  /** `SMEMBERS`: reads one key, which the tenant ACL does scope; the safe alternative to `scan`. */
  readonly sMembers: (key: string) => Promise<Result<string[], HostError>>;
  /**
   * `true` if set. Pass `expiresInSec` to take the key and its TTL atomically
   * (`SET NX EX`): the only crash-safe lock, since a separate expire leaves a key
   * held forever if the process dies in the gap.
   */
  readonly setNx: (key: string, value: string, opts?: { expiresInSec?: number }) => Promise<Result<boolean, HostError>>;
  /**
   * Atomic, not `GET` then `DEL`: a successor may acquire the key between them,
   * and an expired holder must never delete the successor's lock.
   */
  readonly compareAndDelete: (key: string, expectedValue: string) => Promise<Result<boolean, HostError>>;
  /** Atomically renew a lease only while its ownership token still matches. */
  readonly compareAndExpire?: (key: string, expectedValue: string, expiresInSec: number) => Promise<Result<boolean, HostError>>;
  /** One optimistic transaction; HITL fences writes with the worker's live lease token. */
  readonly setIfValue?: (
    guardKey: string,
    expectedValue: string,
    key: string,
    value: string,
    opts: RedisExpiry,
  ) => Promise<Result<boolean, HostError>>;
  /**
   * Write all of `writes` only while every guard holds, in one WATCH/MULTI/EXEC
   * (no Lua: the tenant ACL denies EVAL, ADR-0067). `false` means nothing was
   * written. Both lists are non-empty: a WATCH of no key is a Redis error. A
   * guard changing between WATCH and EXEC retries a bounded number of times.
   */
  readonly setAllIfValues?: (
    guards: readonly [RedisValueGuard, ...RedisValueGuard[]],
    writes: readonly [RedisGuardedWrite, ...RedisGuardedWrite[]],
  ) => Promise<Result<boolean, HostError>>;
  /** Atomically: `guardKey` must exist, holding one of `guardIn` when given, and `key` is created only if absent. */
  readonly setNxIfPresent?: (
    guardKey: string,
    key: string,
    value: string,
    opts: { readonly expiresInSec: number; readonly guardIn?: readonly string[] | undefined },
  ) => Promise<Result<"not-present" | "created" | "exists", HostError>>;
  /** Read every field of a hash. An absent key yields an empty record, not an error. */
  readonly hGetAll?: (key: string) => Promise<Result<Readonly<Record<string, string>>, HostError>>;
  /**
   * The TTL is set in the same `MULTI`: a separate `EXPIRE` leaves the key
   * unbounded if the process dies in the gap. Optional and paired with
   * `hGetAll`; a consumer proves both present (`asCheckpointerRedisPort`).
   */
  readonly hSet?: (
    key: string,
    field: string,
    value: string,
    opts?: { readonly expiresInSec?: number },
  ) => Promise<Result<void, HostError>>;
  /**
   * One optimistic `WATCH`/`MULTI` that saturates numeric axes and writes markers,
   * numerics (cost first) and an optional `EXPIRE`. Only a proven WATCH conflict
   * retries; a transaction that may have committed is never replayed.
   */
  readonly appendSpend?: (append: RedisSpendAppend) => Promise<Result<void, HostError>>;
  /** `EXPIRE` on the spend hash. An absent hash (before the first LLM call) is not an error. */
  readonly retainSpend?: (retention: RedisSpendRetention) => Promise<Result<void, HostError>>;
}

/** Parsed once at composition, so no HITL worker starts on a partial transaction surface. */
export type HitlRedisPort = Pick<
  RedisPort,
  "get" | "del" | "sAdd" | "sRem" | "sMembers" | "setNx" | "compareAndDelete"
> & {
  readonly compareAndExpire: NonNullable<RedisPort["compareAndExpire"]>;
  readonly setIfValue: NonNullable<RedisPort["setIfValue"]>;
  readonly setAllIfValues: NonNullable<RedisPort["setAllIfValues"]>;
  readonly setNxIfPresent: NonNullable<RedisPort["setNxIfPresent"]>;
};

export type RedisConnectivityPort = {
  readonly ping: () => Promise<Result<void, HostError>>;
}

/**
 * Finds the active tenant whose run store owns a run id, for routing a signed-in
 * user's `/runs/:runId…` request to that run's tenant. `undefined` means no
 * active tenant holds the run; an infrastructure failure is an Err.
 */
export type RunTenantPort = {
  readonly tenantOfRun: (runId: string) => Promise<Result<Tenant | undefined, HostError>>;
}

/**
 * Tenant-registry event propagation (AD-5). Separate from `RedisPort` because a
 * subscribing connection cannot serve normal commands.
 */
export type RedisPubSubPort = {
  readonly publish: (channel: string, message: string) => Promise<Result<void, HostError>>;
  readonly subscribe: (
    channel: string,
    handler: (message: string) => void,
  ) => Promise<Result<{ readonly unsubscribe: () => Promise<void> }, HostError>>;
}

/**
 * Boot resources shared across runs; each run allocates its own authority,
 * metered facades, capability map, cache and checkpoint adapters.
 */
export type SharedInfra = {
  readonly llm: LlmClient;
  /** Composition-owned model policy used for both provider egress and pricing. */
  readonly llmPricingModel: LlmPricingModel;
  readonly redis: RedisPort;
  /**
   * Stock wiring supplies a `redis-fallback` memory ledger. An injected
   * `authoritative` ledger (e.g. file) is never displaced by Redis.
   */
  readonly spendLedger: SpendLedgerPort;
  readonly tracer: Tracer;
  /** The Foundry run-summary observer when Foundry is a trace backend, else a no-op. */
  readonly observer: Observer;
  /** What spans may carry of prompts, outputs and node data; `null` redacts it. */
  readonly contentFilter: ContentFilter | null;
  readonly prompts: PromptAccess | null;
  readonly logger: LogPort;
  /**
   * Connected at boot, closed at shutdown. Boot-scoped LLM clients become
   * run-scoped metered facades before reaching a NodeContext.
   *
   * @satisfies ADR-0051 — Extensible capability registry
   */
  readonly capabilities: readonly CapabilityHandle[];
}

// CircuitPort / CircuitConfig live in domain/circuit-guard.ts, not here: they are
// domain concepts, and keeping them there preserves the ports → domain direction.

export type SpendLedgerMetadata =
  | {
      readonly role: "redis-fallback";
      readonly backend: "memory";
      readonly durability: "process";
    }
  | {
      readonly role: "authoritative";
      readonly backend: "file" | "redis";
      readonly durability: "restart";
    };

/**
 * Per-run LLM spend across execution slices: without it a run that parks and
 * resumes starts from zero (five parks, six budgets). Hydrate once per slice,
 * append once per settled call; appends must be monotone and commutative.
 */
export type SpendLedgerPort = {
  readonly metadata: SpendLedgerMetadata;
  /**
   * An unknown run reads as `NO_SPEND`. An infrastructure failure is an error:
   * budget-enforcing callers fail closed; non-enforcing ones may meter from zero.
   */
  readonly read: (runId: RunId) => Promise<Result<Spend, HostError>>;
  /**
   * Every delta must survive concurrent calls in any order. A write that may have
   * committed is never replayed; only a proven-uncommitted conflict may retry.
   */
  readonly add: (runId: RunId, delta: Spend) => Promise<Result<void, HostError>>;
};

/**
 * Stores a digest of each team token, never the raw token. The store owns its
 * digest scheme (ADR-0113) and moves an older record to the active digest when
 * its token is used.
 */
export type TokenStorePort = {
  /** Ok(null) if not found. */
  readonly resolve: (token: TeamTokenShaped) => Promise<Result<TokenGrant | null, HostError>>;
  /** Err if the team already has a token. */
  readonly store: (team: string, token: TeamTokenShaped, grant: TokenGrant) => Promise<Result<void, HostError>>;
  readonly listTeams: () => Promise<Result<readonly TokenGrant[], HostError>>;
  /** Idempotent. */
  readonly revoke: (team: string) => Promise<Result<void, HostError>>;
  /**
   * Idempotently store a team's grant under a precomputed digest (#238). A
   * store that only digests raw tokens omits this; boot then refuses a digest
   * seed rather than silently dropping it.
   */
  readonly seedDigest?: (team: string, digest: TokenDigest, grant: TokenGrant) => Promise<Result<void, HostError>>;
}

/** The boot diagnostic of a digesting store (ADR-0113); only the boot report reads it. */
export type TokenDigestCensusPort = {
  readonly posture: TokenDigestPosture;
  readonly digestCensus: () => Promise<Result<DigestCensus, HostError>>;
}
