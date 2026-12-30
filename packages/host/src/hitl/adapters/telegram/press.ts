/**
 * What a review message's buttons carry. Telegram allows 64 bytes, too few for
 * a run and node id, so a button carries its decision and a short random token
 * that the host keeps beside the one opening of the gate it decides. The token is no credential:
 * whoever presses is authorized by their own user id. Pure.
 */

import { err, ok } from "@fuguejs/framework";
import type { HumanAction, Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { Brand } from "../../../domain/primitives.js";

/** Stands for one posted review; 128 random bits, base64url. */
export type PressToken = Brand<string, "PressToken">;

export const PRESS_TOKEN_BYTES = 16;

export const parsePressToken = (raw: unknown): Result<PressToken, "press-token-invalid"> =>
  typeof raw === "string" && /^[A-Za-z0-9_-]{22}$/.test(raw) ? ok(raw as PressToken) : err("press-token-invalid");

export type PressedDecision = "approve" | "reject";

export interface Press {
  readonly decision: PressedDecision;
  readonly token: PressToken;
}

const PREFIX = "fugue";

export const pressDataOf = ({ decision, token }: Press): string => `${PREFIX}:${decision}:${token}`;

/** `undefined` for a button that is not a review's. */
export const parsePressData = (raw: string): Press | undefined => {
  const [prefix, decision, rawToken, ...rest] = raw.split(":");
  if (prefix !== PREFIX || rest.length > 0 || (decision !== "approve" && decision !== "reject")) return undefined;
  const token = parsePressToken(rawToken);
  return token.ok ? { decision, token: token.value } : undefined; // unread-failure: a token of another shape is no button of ours
};

/** No `actor`: the human-review hook sets it from the decision's approver. A button cannot ask for a reason. */
export const actionOf = (decision: PressedDecision): HumanAction =>
  match(decision)
    .returnType<HumanAction>()
    .with("approve", () => ({ kind: "approve" }))
    .with("reject", () => ({ kind: "reject", reason: "(no reason provided)" }))
    .exhaustive();
