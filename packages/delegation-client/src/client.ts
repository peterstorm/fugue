/**
 * The delegation client: starts a DAG's run and re-authorizes a parked one,
 * presenting the realm token and, when the host requires it, the user's
 * Entra token for the run's agent (ADR-0110). The shell: it reads what the
 * host publishes, asks the EntraUserTokens port for the one token that
 * presentation needs, and posts. When the host answers that Conditional
 * Access refused the grant and names the claims Entra asked for (ADR-0111),
 * it asks once more for a fresh token carrying them and posts again: one
 * step-up, never a loop. Every decision is the pure core's (requirement.ts,
 * realm-identity.ts).
 *
 * The host sends no CORS headers: in a browser, serve the app and the host
 * from one origin (a gateway or the app's own server proxying `/dags` and
 * `/runs`), and pass that origin as `host`.
 */

import { z } from "zod";
import type { EntraUserToken } from "./entra.js";
import { segmentOf, type PathSegment } from "./path-segment.js";
import { realmIdentityOf, type RealmTokenFault } from "./realm-identity.js";
import {
  DELEGATED_AUTHORIZATION_HEADER,
  nextPresentation,
  reauthorizationOf,
  runDelegationOf,
  type DelegatedPresentation,
  type ManifestRefusal,
  type Reauthorization,
  type RunDelegation,
  type Unreadable,
} from "./requirement.js";
import { err, ok, type Result } from "./result.js";
import type { EntraUserTokens, TokenFreshness, UserTokenFault } from "./user-tokens.js";

export type FugueDelegationClientDeps = {
  /** The host's base URL; in a browser, the app's own origin (see above). */
  readonly host: URL;
  /** A current realm access token for the signed-in user (with keycloak-js, refresh the token if it is near expiry, then read it). A rejection answers `realm-token-unavailable`. */
  readonly realmToken: () => Promise<string>;
  readonly userTokens: EntraUserTokens;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Per-request deadline in ms; default 30000. */
  readonly timeoutMs?: number;
};

/** A run the host accepted: finished in the request, or queued for durable execution (poll `GET /runs/:id`). */
export type RunStarted =
  | { readonly kind: "completed"; readonly output: unknown; readonly runId?: string }
  | { readonly kind: "queued"; readonly runId: string };

/** Why a run did not start, or a parked run was not re-authorized. */
export type DelegationClientFault =
  | RealmTokenFault
  /** The realm token source failed (a session that can no longer be refreshed): sign the user in again. Carries no message, which could quote the token. */
  | { readonly kind: "realm-token-unavailable" }
  /** The DAG or run id is empty, a dot segment, or a lone surrogate: no path segment can carry it, and nothing was sent. */
  | { readonly kind: "id-invalid"; readonly which: "dag" | "run" }
  /** The manifest says the host refuses every run of this DAG: no token was asked for. */
  | { readonly kind: "refused-before-run"; readonly refusal: ManifestRefusal }
  | { readonly kind: "user-token"; readonly fault: UserTokenFault }
  /** The run is not parked awaiting re-authorization, or its window closed, or its agent cannot take a token. */
  | { readonly kind: "not-reauthorizable"; readonly reauthorization: Exclude<Reauthorization, { readonly kind: "open" }> }
  /** The host answered an error: its `error` kind and `message`, and `details` as sent (a refusal names its check). */
  | { readonly kind: "host-refused"; readonly status: number; readonly error: string; readonly message: string; readonly details?: unknown }
  | { readonly kind: "host-unreachable"; readonly operation: string; readonly why: string }
  | { readonly kind: "answer-unreadable"; readonly operation: string; readonly why: string };

export type FugueDelegationClient = {
  /** Start a run of `dagId` with `input`, presenting the user's Entra token when the DAG delegates. */
  readonly startRun: (dagId: string, input: unknown) => Promise<Result<RunStarted, DelegationClientFault>>;
  /** Re-authorize a run parked awaiting re-authorization, with a fresh Entra token for its agent, carrying the claims its block names. */
  readonly reauthorize: (runId: string) => Promise<Result<{ readonly runId: string }, DelegationClientFault>>;
};

type Answer = { readonly status: number; readonly body: unknown };

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Resolve a host-relative path under the host's subpath, never above its origin. */
const resolveHostUrl = (host: URL, path: string): string => {
  const base = new URL(host.href);
  if (!base.pathname.endsWith("/")) base.pathname = `${base.pathname}/`;
  base.search = "";
  base.hash = "";
  return new URL(path.replace(/^\/+/, ""), base).toString();
};

/** A body as JSON, `undefined` when empty or not JSON (a host error page). */
const jsonOf = (text: string): unknown => {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch { // unread-failure: a non-JSON body is left to the caller's schema to report unreadable
    return undefined; // not JSON: the caller's schema reports it unreadable
  }
};

const HostErrorWire = z.looseObject({ ok: z.literal(false), error: z.string(), message: z.string(), details: z.unknown().optional() });
/** JSON has no `undefined`, so a run that returned nothing has no `data`. */
const CompletedWire = z.looseObject({ ok: z.literal(true), data: z.unknown().optional(), runId: z.string().optional() });
const QueuedWire = z.looseObject({ ok: z.literal(true), data: z.looseObject({ runId: z.string(), status: z.literal("queued") }) });
const ReauthorizedWire = z.looseObject({ ok: z.literal(true), data: z.looseObject({ runId: z.string(), status: z.literal("reauthorized") }) });

/** A non-2xx answer as the host's error; an answer that is not one is unreadable. */
const refusalOf = (operation: string, answer: Answer): DelegationClientFault => {
  const parsed = HostErrorWire.safeParse(answer.body);
  return parsed.success
    ? {
        kind: "host-refused",
        status: answer.status,
        error: parsed.data.error,
        message: parsed.data.message,
        ...(parsed.data.details === undefined ? {} : { details: parsed.data.details }),
      }
    : { kind: "answer-unreadable", operation, why: `HTTP ${answer.status} without the host's error body` };
};

const unreadableAt = (operation: string, fault: Unreadable): DelegationClientFault => ({ kind: "answer-unreadable", operation, why: fault.why });

const bearer = (realmToken: string) => ({ Authorization: `Bearer ${realmToken}` });

/** The host a client talks to: its one call, an authenticated read of what it publishes, and its one way of presenting a user token. */
type Session = {
  /** The current realm token, or `realm-token-unavailable` when its source fails: the one place that source's rejection becomes a fault. */
  readonly realmToken: () => Promise<Result<string, DelegationClientFault>>;
  readonly call: (operation: string, method: "GET" | "POST", path: string, headers: Record<string, string>, body?: unknown) => Promise<Result<Answer, DelegationClientFault>>;
  /** GET `path` as the realm token's user: a 200 body through `parse`, any other answer as the host's refusal. */
  readonly read: <T>(operation: string, path: string, realmToken: string, parse: (body: unknown) => Result<T, DelegationClientFault>) => Promise<Result<T, DelegationClientFault>>;
  /** The headers that present `presentation` for the realm token's user, or why they cannot be built. */
  readonly presented: (realmToken: string, presentation: DelegatedPresentation, freshness: TokenFreshness) => Promise<Result<Record<string, string>, DelegationClientFault>>;
};

const sessionOf = (deps: FugueDelegationClientDeps): Session => {
  const fetchImpl = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const timeoutMs = deps.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const call: Session["call"] = async (operation, method, path, headers, body) => {
    try {
      const res = await fetchImpl(resolveHostUrl(deps.host, path), {
        method,
        headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return ok({ status: res.status, body: jsonOf(await res.text()) });
    } catch (e) {
      return err({ kind: "host-unreachable", operation, why: why(e) });
    }
  };
  const presented: Session["presented"] = async (realmToken, presentation, freshness) => {
    const identity = realmIdentityOf(realmToken);
    if (!identity.ok) return identity;
    const token: Result<EntraUserToken, UserTokenFault> = await deps.userTokens({ presentation, identity: identity.value, freshness });
    return token.ok ? ok({ [DELEGATED_AUTHORIZATION_HEADER]: `Bearer ${token.value}` }) : err({ kind: "user-token", fault: token.error });
  };
  const realmToken: Session["realmToken"] = async () => {
    try {
      return ok(await deps.realmToken());
    } catch {
      return err({ kind: "realm-token-unavailable" }); // its error is the token library's and may quote the token: dropped
    }
  };
  const read: Session["read"] = async (operation, path, realmToken, parse) => {
    const answer = await call(operation, "GET", path, bearer(realmToken));
    if (!answer.ok) return answer;
    return answer.value.status === 200 ? parse(answer.value.body) : err(refusalOf(operation, answer.value));
  };
  return { realmToken, call, read, presented };
};

const READ_MANIFEST = "read the DAG's manifest";
const START_RUN = "start the run";
const READ_RUN = "read the run";
const REAUTHORIZE_RUN = "re-authorize the run";

/** The run start's answer: 200 the finished run, 202 a queued one, anything else the host's refusal. Pure. */
const startedOf = (answer: Answer): Result<RunStarted, DelegationClientFault> => {
  if (answer.status === 202) {
    const queued = QueuedWire.safeParse(answer.body);
    return queued.success ? ok({ kind: "queued", runId: queued.data.data.runId }) : err({ kind: "answer-unreadable", operation: START_RUN, why: "202 without a queued run id" });
  }
  if (answer.status === 200) {
    const completed = CompletedWire.safeParse(answer.body);
    return completed.success
      ? ok({ kind: "completed", output: completed.data.data, ...(completed.data.runId === undefined ? {} : { runId: completed.data.runId }) })
      : err({ kind: "answer-unreadable", operation: START_RUN, why: "200 without the run's output" });
  }
  return err(refusalOf(START_RUN, answer));
};

/** A DAG's delegation, read from its manifest. */
const delegationFor = (session: Session, realmToken: string, dag: PathSegment): Promise<Result<RunDelegation, DelegationClientFault>> =>
  session.read(READ_MANIFEST, `/dags/${dag}/manifest`, realmToken, (body) => {
    const delegation = runDelegationOf(body);
    if (delegation.ok) return delegation;
    return err(delegation.error.kind === "unreadable" ? unreadableAt(READ_MANIFEST, delegation.error) : { kind: "refused-before-run", refusal: delegation.error });
  });

/** Where a run stands on re-authorization, from its status. */
const reauthorizationFor = (session: Session, realmToken: string, run: PathSegment): Promise<Result<Reauthorization, DelegationClientFault>> =>
  session.read(READ_RUN, `/runs/${run}`, realmToken, (body) => {
    const parked = reauthorizationOf(body);
    return parked.ok ? parked : err(unreadableAt(READ_RUN, parked.error));
  });

/** One POST as the realm token's user: what it does (named in a fault), where it goes, and the JSON it sends, if any. */
type HostPost = { readonly operation: string; readonly path: string; readonly realmToken: string; readonly body?: unknown };

/** Posts `request` with the realm token in `Authorization` and `headers` beside it. */
const post = (session: Session, request: HostPost, headers: Record<string, string> = {}): Promise<Result<Answer, DelegationClientFault>> =>
  session.call(request.operation, "POST", request.path, { ...bearer(request.realmToken), ...headers }, request.body);

/**
 * Posts `request` presenting `presentation`, then asks the core what to
 * present next (`nextPresentation`): when it names a stepped-up presentation,
 * one more fresh token for it and one more post; whatever the host answers
 * then is the answer.
 */
const postPresented = async (
  session: Session,
  request: HostPost,
  presentation: DelegatedPresentation,
  freshness: TokenFreshness,
): Promise<Result<Answer, DelegationClientFault>> => {
  const present = async (presenting: DelegatedPresentation, fresh: TokenFreshness): Promise<Result<Answer, DelegationClientFault>> => {
    const presented = await session.presented(request.realmToken, presenting, fresh);
    return presented.ok ? post(session, request, presented.value) : presented;
  };
  const answer = await present(presentation, freshness);
  if (!answer.ok) return answer;
  const next = nextPresentation(presentation, answer.value.status, answer.value.body);
  return next === undefined ? answer : present(next, "fresh");
};

const startRunOver =
  (session: Session): FugueDelegationClient["startRun"] =>
  async (dagId, input) => {
    const dag = segmentOf(dagId);
    if (dag === undefined) return err({ kind: "id-invalid", which: "dag" });
    const realm = await session.realmToken();
    if (!realm.ok) return realm;
    const realmToken = realm.value;
    const delegation = await delegationFor(session, realmToken, dag);
    if (!delegation.ok) return delegation;
    const request: HostPost = { operation: START_RUN, path: `/dags/${dag}/run`, realmToken, body: input };
    const answer =
      delegation.value.kind === "delegated"
        ? await postPresented(session, request, delegation.value.presentation, "cached")
        : await post(session, request);
    return answer.ok ? startedOf(answer.value) : answer;
  };

const reauthorizeOver =
  (session: Session): FugueDelegationClient["reauthorize"] =>
  async (runId) => {
    const run = segmentOf(runId);
    if (run === undefined) return err({ kind: "id-invalid", which: "run" });
    const realm = await session.realmToken();
    if (!realm.ok) return realm;
    const realmToken = realm.value;
    const parked = await reauthorizationFor(session, realmToken, run);
    if (!parked.ok) return parked;
    if (parked.value.kind !== "open") return err({ kind: "not-reauthorizable", reauthorization: parked.value });
    if (parked.value.endpoint !== `/runs/${run}/delegation`) {
      return err(unreadableAt(READ_RUN, {
        kind: "unreadable",
        why: "reauthorization endpoint does not match the run id",
      }));
    }
    // Fresh: the host refused what the earlier token led to; one held from before would be refused again.
    const answer = await postPresented(session, { operation: REAUTHORIZE_RUN, path: parked.value.endpoint, realmToken }, parked.value.presentation, "fresh");
    if (!answer.ok) return answer;
    if (answer.value.status !== 202) return err(refusalOf(REAUTHORIZE_RUN, answer.value));
    const accepted = ReauthorizedWire.safeParse(answer.value.body);
    return accepted.success
      ? ok({ runId: accepted.data.data.runId })
      : err({ kind: "answer-unreadable", operation: REAUTHORIZE_RUN, why: "202 without the reauthorized run" });
  };

export const createFugueDelegationClient = (deps: FugueDelegationClientDeps): FugueDelegationClient => {
  const session = sessionOf(deps);
  return { startRun: startRunOver(session), reauthorize: reauthorizeOver(session) };
};
