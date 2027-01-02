/**
 * One mutable spend/reservation cell shared by every LLM client in an execution slice.
 * Pure accounting remains in `domain/llm-meter`; this shell sequences provider
 * settlement, logging, and one awaited ledger append (ADR-0082/0083).
 */

import type {
  Breach,
  BudgetCapability,
  CacheTtl,
  Capability,
  Ceilings,
  ConversationCachePolicy,
  DagId,
  FrameworkError,
  LlmPricingModel,
  LlmRequest,
  LlmResponse,
  NodeId,
  Result,
  RunId,
  SendWithToolsRequest,
  SingleShotCachePolicy,
  Spend,
  TokenUsage,
  ToolLoopTurnMeter,
  ToolLoopTurnOutcome,
} from "@fuguejs/framework";
import {
  DEFAULT_CACHE_TTL,
  NO_SPEND,
  NO_TOKENS,
  PersistedFrameworkErrorSchema,
  addSpend,
  err,
  formatBreach,
  isPricedModel,
  ok,
  remainingFor,
  safeErrorMessage,
  snapshotSpend,
  spendOfCall,
  spendOfTurns,
  spendOfUnknownCall,
  totalTokens,
  unknownUsageCall,
  unpricedCall,
  usageOfError,
  isObjectLike,
  readOwnDataProperty,
  readOptionalOwnDataProperty,
} from "@fuguejs/framework";
import type { LogPort, SpendLedgerPort } from "../ports.js";
import { formatHostError } from "../domain/host-error.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import {
  accumulate,
  admitCandidate,
  emptyMeter,
  emptyReservation,
  learnObservedCall,
  projectedSpend,
  releaseReservation,
  spendFor,
  type LlmMeter,
  type ReservationState,
} from "../domain/llm-meter.js";

export type MeteredLlmOperation = "sendStructured" | "sendWithTools";

interface MeteredRequestBase {
  readonly nodeId: NodeId;
  readonly model: string;
  readonly cache?: SingleShotCachePolicy | ConversationCachePolicy | undefined;
}

export interface MeteredRequest<O> extends MeteredRequestBase {
  readonly schema: LlmRequest<O>["schema"];
}

export type HydratedSpend =
  | { readonly kind: "known"; readonly spend: Spend }
  | { readonly kind: "unknown" };

type RunSpendAuthorityBase = {
  readonly dagId: DagId;
  readonly runId: RunId;
  readonly ledger: SpendLedgerPort;
  readonly logger: LogPort;
};

/** Budget and hydration are coupled so a budgeted authority cannot start from a guess. */
export type RunSpendAuthorityDeps = RunSpendAuthorityBase &
  (
    | { readonly limits?: undefined; readonly hydrated: HydratedSpend }
    | {
        readonly limits: Ceilings;
        readonly hydrated: { readonly kind: "known"; readonly spend: Spend };
      }
  );

type RunSpendExecution<O> = {
  readonly clientKey: Capability;
  readonly operation: MeteredLlmOperation;
  readonly pricingModel?: LlmPricingModel;
  readonly request: MeteredRequest<O>;
  readonly call: () => Promise<Result<LlmResponse<O>, FrameworkError>>;
};

type RunSpendToolLoopExecution<O> = {
  readonly clientKey: Capability;
  readonly operation: "sendWithTools";
  readonly pricingModel?: LlmPricingModel;
  readonly request: SendWithToolsRequest<O>;
  readonly call: (meter: ToolLoopTurnMeter) => Promise<Result<LlmResponse<O>, FrameworkError>>;
};

export interface RunSpendAuthority {
  readonly budget: BudgetCapability;
  readonly execute: <O>(args: RunSpendExecution<O>) =>
    Promise<Result<LlmResponse<O>, FrameworkError>>;
  /** Run one tool loop with per-turn admission and settlement. */
  readonly executeToolLoop: <O>(args: RunSpendToolLoopExecution<O>) =>
    Promise<Result<LlmResponse<O>, FrameworkError>>;
}

const writeTtlOf = (cache: MeteredRequestBase["cache"]): CacheTtl =>
  cache === undefined || cache.kind === "none" ? DEFAULT_CACHE_TTL : cache.ttl;

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// The descriptor read is `framework/src/types/own-data.ts`; the wording stays local.
const ownDataValue = (value: object, key: PropertyKey): Result<unknown, string> => {
  const read = readOwnDataProperty(value, key);
  return read !== undefined
    ? ok(read.value)
    : err(`'${String(key)}' must be an own data property`);
};

const tokenUsageOf = (value: unknown): TokenUsage | undefined => {
  if (!isObjectLike(value)) return undefined;
  try {
    const tokensIn = ownDataValue(value, "tokensIn");
    const tokensOut = ownDataValue(value, "tokensOut");
    const cacheWriteTokens = ownDataValue(value, "cacheWriteTokens");
    const cacheReadTokens = ownDataValue(value, "cacheReadTokens");
    if (!tokensIn.ok) return undefined; // unread-failure: missing own field means unknown usage
    if (!tokensOut.ok) return undefined; // unread-failure: missing own field means unknown usage
    if (!cacheWriteTokens.ok) return undefined; // unread-failure: missing own field means unknown usage
    if (!cacheReadTokens.ok) return undefined; // unread-failure: missing own field means unknown usage
    if (
      !isNonNegativeSafeInteger(tokensIn.value) ||
      !isNonNegativeSafeInteger(tokensOut.value) ||
      !isNonNegativeSafeInteger(cacheWriteTokens.value) ||
      !isNonNegativeSafeInteger(cacheReadTokens.value)
    ) {
      return undefined;
    }
    const usage: TokenUsage = {
      tokensIn: tokensIn.value,
      tokensOut: tokensOut.value,
      cacheWriteTokens: cacheWriteTokens.value,
      cacheReadTokens: cacheReadTokens.value,
    };
    return usage.cacheWriteTokens <= usage.tokensIn &&
        usage.cacheReadTokens <= usage.tokensIn - usage.cacheWriteTokens
      ? usage
      : undefined;
  } catch {
    // unread-failure: an uninspectable usage object is treated as unknown
    return undefined;
  }
};

type SettledUsage =
  | { readonly kind: "known"; readonly usage: TokenUsage }
  | { readonly kind: "unknown" };

type SettledLlmResult<O> = {
  readonly result: Result<LlmResponse<O>, FrameworkError>;
  readonly usage: SettledUsage;
  readonly turns?: readonly TokenUsage[] | undefined;
};

/** Parse one runtime client outcome before accounting or returning it. */
const settledLlmResult = <O>(
  raw: unknown,
  nodeId: NodeId,
  operation: MeteredLlmOperation,
): SettledLlmResult<O> => {
  const malformed = (detail: string): SettledLlmResult<O> => ({
    result: err({
      kind: "node-crash",
      nodeId,
      retriability: "non-retriable",
      message: `LlmClient.${operation} returned a malformed Result: ${detail}`,
    }),
    usage: { kind: "unknown" },
  });

  if (!isObjectLike(raw)) return malformed("expected an object");
  try {
    const outcome = ownDataValue(raw, "ok");
    if (!outcome.ok) return malformed(outcome.error);
    if (outcome.value === true) {
      const responseValue = ownDataValue(raw, "value");
      if (!responseValue.ok || !isObjectLike(responseValue.value)) {
        return malformed("successful Result.value must be an own response object");
      }
      const response = responseValue.value;
      const usage = tokenUsageOf(response);
      if (usage === undefined) return malformed("successful response has invalid token usage");
      const output = ownDataValue(response, "output");
      if (!output.ok) return malformed(`successful response ${output.error}`);
      const rawText = ownDataValue(response, "rawText");
      if (!rawText.ok || typeof rawText.value !== "string") {
        return malformed("successful response rawText must be an own string data property");
      }
      // `thinking` is optional: absent is valid, an accessor is malformed.
      const thinkingRead = readOptionalOwnDataProperty(response, "thinking");
      if (thinkingRead.kind === "accessor") {
        return malformed("successful response thinking must be an own data property when present");
      }
      const thinking = thinkingRead.kind === "data" ? thinkingRead.value : undefined;
      if (thinking !== undefined && typeof thinking !== "string") {
        return malformed("successful response thinking must be a string when present");
      }
      const turnsRead = readOptionalOwnDataProperty(response, "turns");
      if (turnsRead.kind === "accessor") {
        return malformed("successful response turns must be an own data property when present");
      }
      let turns: readonly TokenUsage[] | undefined;
      if (turnsRead.kind === "data") {
        if (!Array.isArray(turnsRead.value)) {
          return malformed("successful response turns must be an array when present");
        }
        const parsedTurns: TokenUsage[] = [];
        for (const [index, turn] of turnsRead.value.entries()) {
          const parsedTurn = tokenUsageOf(turn);
          if (parsedTurn === undefined) {
            return malformed(`successful response turns[${index}] has invalid token usage`);
          }
          parsedTurns.push(parsedTurn);
        }
        turns = Object.freeze(parsedTurns);
      }
      return {
        result: ok({
          // LlmClient owns the one schema parse; re-parsing would apply Zod transforms twice.
          output: output.value as O,
          rawText: rawText.value,
          ...(thinking !== undefined ? { thinking } : {}),
          ...(turns !== undefined ? { turns } : {}),
          ...usage,
        }),
        usage: { kind: "known", usage },
        ...(turns !== undefined ? { turns } : {}),
      };
    }
    if (outcome.value === false) {
      const errorValue = ownDataValue(raw, "error");
      if (!errorValue.ok) return malformed(errorValue.error);
      const parsed = PersistedFrameworkErrorSchema.safeParse(errorValue.value);
      if (!parsed.success) return malformed("error payload is not a FrameworkError");
      const partial = usageOfError(parsed.data);
      if (partial === undefined) {
        return { result: err(parsed.data), usage: { kind: "unknown" } };
      }
      const usage = tokenUsageOf(partial);
      return usage === undefined
        ? malformed("error payload has invalid token usage")
        : { result: err(parsed.data), usage: { kind: "known", usage } };
    }
    return malformed("the 'ok' discriminant is not boolean");
  } catch (error) {
    return malformed(`property access failed: ${safeErrorMessage(error)}`);
  }
};

const spendFields = ({ usd, ...axes }: Spend): Record<string, unknown> => ({
  ...axes,
  ...(usd.kind === "priced"
    ? { usdMicros: usd.micros }
    : { usdMicros: usd.knownMicros, unpricedModels: [...usd.models] }),
});

/** Authority-shell policy for a typed reservation invariant failure. */
export const releaseAuthorityReservation = (
  state: ReservationState,
  logger: LogPort,
  context: Record<string, string>,
): ReservationState => {
  const released = releaseReservation(state);
  if (released.ok) return released.value;
  logWithoutThrowing(logger, "error", "llm.reservation-release-failed", {
    ...context,
    errorKind: released.error.kind,
    inFlight: released.error.inFlight,
    consequence: "reservation state retained; no additional budget headroom granted",
  });
  return state;
};

type ResolvedPricing = Readonly<{
  readonly model: string;
  readonly forcedUnpriced: boolean;
}>;

const spendForResolvedPricing = (
  pricing: ResolvedPricing,
  settledUsage: SettledUsage,
  turns: readonly TokenUsage[] | undefined,
  writeTtl: CacheTtl,
): Spend => {
  if (pricing.forcedUnpriced) {
    if (settledUsage.kind === "unknown") {
      return unknownUsageCall(unpricedCall(0, pricing.model).usd);
    }
    return turns !== undefined && turns.length > 0
      ? turns.reduce<Spend>(
          (sum, turnUsage) => addSpend(sum, unpricedCall(totalTokens(turnUsage), pricing.model)),
          NO_SPEND,
        )
      : unpricedCall(totalTokens(settledUsage.usage), pricing.model);
  }
  if (settledUsage.kind === "unknown") return spendOfUnknownCall(pricing.model);
  return turns !== undefined && turns.length > 0
    ? spendOfTurns(pricing.model, turns, writeTtl)
    : spendOfCall(pricing.model, settledUsage.usage, writeTtl);
};

export const createRunSpendAuthority = (
  deps: RunSpendAuthorityDeps,
): RunSpendAuthority => {
  const { dagId, runId, limits, hydrated, ledger, logger } = deps;
  let meter: LlmMeter = hydrated.kind === "known"
    ? accumulate(emptyMeter(), runId, hydrated.spend)
    : emptyMeter();
  let reservation: ReservationState = emptyReservation;

  const attribution = (
    nodeId: NodeId,
    clientKey: Capability,
  ): Record<string, string> => ({
    dagId: dagId as string,
    runId: runId as string,
    nodeId: nodeId as string,
    clientKey,
  });

  const refusal = (
    nodeId: NodeId,
    clientKey: Capability,
    breach: Breach,
    settled: Spend,
    inFlight: number,
  ): FrameworkError => {
    logWithoutThrowing(logger, "warn", "LLM budget exceeded — refusing call", {
      ...attribution(nodeId, clientKey),
      reason: formatBreach(breach),
      basis: breach.basis,
      ceiling: breach.ceiling.kind,
      inFlight,
      settled: spendFields(settled),
    });
    return {
      kind: "llm-budget-exceeded",
      runId,
      nodeId,
      cause: breach,
    };
  };

  const gate = (
    request: MeteredRequestBase,
    clientKey: Capability,
    pricing: ResolvedPricing,
  ): Result<() => void, FrameworkError> => {
    const decision = admitCandidate(
      meter,
      runId,
      reservation,
      limits,
      !pricing.forcedUnpriced && isPricedModel(pricing.model)
        ? { kind: "priced", model: pricing.model }
        : { kind: "unpriced", model: pricing.model },
    );
    if (decision.kind === "refuse") {
      return err(refusal(
        request.nodeId,
        clientKey,
        decision.breach,
        decision.settled,
        decision.inFlight,
      ));
    }
    reservation = decision.state;
    let active = true;
    return ok(() => {
      if (!active) return;
      active = false;
      reservation = releaseAuthorityReservation(
        reservation,
        logger,
        attribution(request.nodeId, clientKey),
      );
    });
  };

  const persist = async (
    nodeId: NodeId,
    clientKey: Capability,
    call: Spend,
    providerOutcome: "success" | FrameworkError["kind"],
  ): Promise<Result<void, string>> => {
    const reportFailure = (reason: string): Result<void, string> => {
      logWithoutThrowing(
        logger,
        limits === undefined ? "warn" : "error",
        "llm.ledger-write-failed",
        {
          ...attribution(nodeId, clientKey),
          reason,
          providerOutcome,
          unrecorded: spendFields(call),
        },
      );
      return err(reason);
    };

    try {
      const appended = await ledger.add(runId, call);
      return appended.ok ? ok(undefined) : reportFailure(formatHostError(appended.error));
    } catch (error) {
      return reportFailure(
        `SpendLedgerPort.add threw across the port boundary: ${safeErrorMessage(error)}`,
      );
    }
  };

  const record = (
    req: MeteredRequestBase,
    clientKey: Capability,
    operation: MeteredLlmOperation,
    pricing: ResolvedPricing,
    settledUsage: SettledUsage,
    turns: readonly TokenUsage[] | undefined,
    turn: number | undefined,
  ): Spend => {
    const writeTtl = writeTtlOf(req.cache);
    const call = spendForResolvedPricing(pricing, settledUsage, turns, writeTtl);
    reservation = learnObservedCall(reservation, call);
    meter = accumulate(meter, runId, call);
    logWithoutThrowing(logger, "info", "llm.metered", {
      ...attribution(req.nodeId, clientKey),
      operation,
      requestedModel: req.model,
      effectiveModel: pricing.model,
      ...(turn === undefined ? {} : { turn }),
      ...(settledUsage.kind === "known"
        ? settledUsage.usage
        : { ...NO_TOKENS, usage: "unknown" }),
      call: spendFields(call),
      cumulative: spendFields(spendFor(meter, runId)),
      ...(limits !== undefined ? { limits: limits.map((c) => `${c.kind}:${c.limit}`) } : {}),
    });
    return call;
  };

  const persistSettled = async (
    req: MeteredRequestBase,
    clientKey: Capability,
    operation: MeteredLlmOperation,
    pricing: ResolvedPricing,
    settledUsage: SettledUsage,
    turns: readonly TokenUsage[] | undefined,
    turn: number | undefined,
    providerOutcome: "success" | FrameworkError["kind"],
    releaseReservationForCall: () => void,
  ): Promise<Result<void, FrameworkError>> => {
    const settledCall = record(req, clientKey, operation, pricing, settledUsage, turns, turn);
    releaseReservationForCall();
    if (providerOutcome !== "success") {
      // Provider outcome is authoritative evidence even when the subsequent
      // durability write fails and becomes the returned budget-enforcement error.
      logWithoutThrowing(logger, "warn", "llm.call-failed", {
        ...attribution(req.nodeId, clientKey),
        operation,
        ...(turn === undefined ? {} : { turn }),
        errorKind: providerOutcome,
        ...(settledUsage.kind === "known" ? settledUsage.usage : { ...NO_TOKENS, usage: "unknown" }),
      });
    }

    const persisted = await persist(
      req.nodeId,
      clientKey,
      settledCall,
      providerOutcome,
    );
    if (!persisted.ok && limits !== undefined) {
      return err({
        kind: "node-crash",
        nodeId: req.nodeId,
        retriability: "non-retriable",
        message:
          `LLM spend could not be durably recorded after provider outcome ` +
          `'${providerOutcome}': ${persisted.error}`,
      });
    }
    return ok(undefined);
  };

  const settle = async <O>(
    req: MeteredRequest<O>,
    clientKey: Capability,
    operation: MeteredLlmOperation,
    pricing: ResolvedPricing,
    rawResult: unknown,
    releaseReservationForCall: () => void,
  ): Promise<Result<LlmResponse<O>, FrameworkError>> => {
    const { result, usage, turns } = settledLlmResult<O>(rawResult, req.nodeId, operation);
    const providerOutcome = result.ok ? "success" : result.error.kind;
    const persisted = await persistSettled(
      req,
      clientKey,
      operation,
      pricing,
      usage,
      turns,
      undefined,
      providerOutcome,
      releaseReservationForCall,
    );
    return persisted.ok ? result : persisted;
  };

  const resolvePricingOf = (
    request: MeteredRequestBase,
    clientKey: Capability,
    pricingModel: LlmPricingModel,
  ): Result<ResolvedPricing, FrameworkError> => {
    if (pricingModel.kind === "request") {
      return ok({ model: request.model, forcedUnpriced: false });
    }
    if (pricingModel.kind === "unpriced") {
      return ok({ model: request.model, forcedUnpriced: true });
    }
    if (request.model !== pricingModel.model) {
      return err({
        kind: "validation",
        nodeId: request.nodeId,
        message:
          `LLM capability '${clientKey}' is bound to model '${pricingModel.model}' ` +
          `but the request named '${request.model}'`,
      });
    }
    return ok({ model: pricingModel.model, forcedUnpriced: false });
  };

  const execute = async <O>({
    clientKey,
    operation,
    pricingModel = { kind: "request" },
    request,
    call,
  }: RunSpendExecution<O>): Promise<Result<LlmResponse<O>, FrameworkError>> => {
    const resolved = resolvePricingOf(request, clientKey, pricingModel);
    if (!resolved.ok) return resolved;
    const pricing = resolved.value;
    const admission = gate(request, clientKey, pricing);
    if (!admission.ok) return admission;
    const release = admission.value;
    try {
      let result: Result<LlmResponse<O>, FrameworkError>;
      try {
        result = await call();
      } catch (error) {
        result = err({
          kind: "node-crash",
          nodeId: request.nodeId,
          retriability: "non-retriable",
          message:
            `LlmClient.${operation} threw across the Result boundary: ` +
            safeErrorMessage(error),
        });
      }
      return await settle(
        request,
        clientKey,
        operation,
        pricing,
        result,
        release,
      );
    } finally {
      release();
    }
  };

  const executeToolLoop = async <O>({
    clientKey,
    pricingModel = { kind: "request" },
    request,
    call,
  }: RunSpendToolLoopExecution<O>): Promise<Result<LlmResponse<O>, FrameworkError>> => {
    const resolved = resolvePricingOf(request, clientKey, pricingModel);
    if (!resolved.ok) return resolved;
    const pricing = resolved.value;
    const admission = gate(request, clientKey, pricing);
    if (!admission.ok) return admission;
    let activeRelease: { readonly turn: number; readonly release: () => void } | undefined = {
      turn: 0,
      release: admission.value,
    };
    let anySettled = false;

    const meter: ToolLoopTurnMeter = Object.freeze({
      admit: async (turn: number): Promise<Result<void, FrameworkError>> => {
        if (turn === 0) return ok(undefined);
        if (activeRelease !== undefined) {
          return err({
            kind: "node-crash",
            nodeId: request.nodeId,
            retriability: "non-retriable",
            message: `tool loop admitted turn ${turn} before turn ${activeRelease.turn} settled`,
          });
        }
        const admitted = gate(request, clientKey, pricing);
        if (!admitted.ok) return err(admitted.error);
        activeRelease = { turn, release: admitted.value };
        return ok(undefined);
      },
      settle: async (
        turn: number,
        outcome: ToolLoopTurnOutcome,
      ): Promise<Result<void, FrameworkError>> => {
        const active = activeRelease;
        if (active === undefined || active.turn !== turn) {
          return err({
            kind: "node-crash",
            nodeId: request.nodeId,
            retriability: "non-retriable",
            message: `tool loop settled turn ${turn} without its admission`,
          });
        }
        activeRelease = undefined;
        anySettled = true;
        let usage: TokenUsage | undefined;
        if (outcome.usage !== undefined) {
          usage = tokenUsageOf(outcome.usage);
          if (usage === undefined) {
            // The turn burned tokens we cannot trust: settle it fail-closed as
            // unknown before refusing, so the budget can never reopen.
            const recorded = await persistSettled(
              request,
              clientKey,
              "sendWithTools",
              pricing,
              { kind: "unknown" },
              undefined,
              turn,
              "node-crash",
              active.release,
            );
            if (!recorded.ok) return recorded;
            return err({
              kind: "node-crash",
              nodeId: request.nodeId,
              retriability: "non-retriable",
              message: `tool loop turn ${turn} reported invalid token usage`,
            });
          }
        }
        return persistSettled(
          request,
          clientKey,
          "sendWithTools",
          pricing,
          usage === undefined ? { kind: "unknown" } : { kind: "known", usage },
          undefined,
          turn,
          outcome.outcome,
          active.release,
        );
      },
    });

    try {
      let raw: unknown;
      try {
        raw = await call(meter);
      } catch (error) {
        raw = err({
          kind: "node-crash",
          nodeId: request.nodeId,
          retriability: "non-retriable",
          message:
            `LlmClient.sendWithTools threw across the Result boundary: ` +
            safeErrorMessage(error),
        });
      }
      const final = settledLlmResult<O>(raw, request.nodeId, "sendWithTools");
      const providerOutcome = final.result.ok ? "success" : final.result.error.kind;
      if (activeRelease !== undefined && activeRelease.turn > 0) {
        // The in-flight turn was admitted but the provider threw before settling it.
        const pending = activeRelease;
        activeRelease = undefined;
        anySettled = true;
        const settledPending = await persistSettled(
          request,
          clientKey,
          "sendWithTools",
          pricing,
          { kind: "unknown" },
          undefined,
          pending.turn,
          providerOutcome,
          pending.release,
        );
        if (!settledPending.ok) return settledPending;
      }
      if (anySettled) return final.result;

      const outer = activeRelease;
      activeRelease = undefined;
      if (outer === undefined) {
        return err({
          kind: "node-crash",
          nodeId: request.nodeId,
          retriability: "non-retriable",
          message: "tool loop settlement had no active admission",
        });
      }
      const persisted = await persistSettled(
        request,
        clientKey,
        "sendWithTools",
        pricing,
        final.usage,
        final.turns,
        undefined,
        providerOutcome,
        outer.release,
      );
      return persisted.ok ? final.result : persisted;
    } finally {
      const active = activeRelease;
      activeRelease = undefined;
      active?.release();
    }
  };

  const budget: BudgetCapability = Object.freeze({
    spent: () => snapshotSpend(spendFor(meter, runId)),
    remaining: () => remainingFor(limits, projectedSpend(meter, runId, reservation)),
  });

  return Object.freeze({ budget, execute, executeToolLoop });
};
