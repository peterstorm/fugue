/**
 * The identity generators the HITL tests share: every value is built through
 * the production parser that is its only builder (parseEntraObjectId,
 * parseEntraPrincipal, parseRealmSubject, markTeam, nodeId,
 * parseTeamsActivityId, epochMsOf), so a generator cannot produce a value
 * those parsers would refuse, and the suites cannot drift apart on what a
 * valid object id, principal, realm subject, team, node id, Teams activity id
 * or decision time is. The decide attempt an admitted caller makes is built
 * the same way, through the one function that issues it (decideAttemptOf over
 * approvalAttemptOf), at the run of the team that admits that caller
 * (admittingTeamOf), so the suites agree on what an admitted caller is. A
 * test whose run may be unknown classifies a request through attemptAtRunOf,
 * which branches between approvalAttemptOf and unknownRunAttemptOf exactly as
 * the service does.
 */

import * as fc from "fast-check";
import { nodeId } from "@fuguejs/framework";
import type { NodeId, Result } from "@fuguejs/framework";
import { markTeam } from "../../../domain/auth.js";
import type { Team } from "../../../domain/auth.js";
import { epochMsOf } from "../../../domain/duration.js";
import { parseEntraObjectId, parseEntraPrincipal } from "../../../domain/entra-guid.js";
import { parseRealmSubject } from "../../../domain/jwt-validation.js";
import type { EntraObjectId } from "../../../domain/run-authority-contract.js";
import type { EpochMs } from "../../../domain/primitives.js";
import { approvalAttemptOf, unknownRunAttemptOf } from "../../decision.js";
import { parseTelegramUserId } from "../../../domain/telegram-id.js";
import type { TelegramUserId } from "../../../domain/telegram-id.js";
import { parseTeamsActivityId, parseTelegramPressId } from "../../types.js";
import type { ApprovalAttempt, ApprovalRequest, DecideAttempt, TeamsActivityId, TelegramPressId } from "../../types.js";

/** The Ok value of a fixture or generator that must be valid; anything else is a broken fixture. */
export const unwrap = <T, E>(r: Result<T, E>): T => {
  if (!r.ok) throw new Error(`fixture is invalid: ${JSON.stringify(r.error)}`);
  return r.value;
};

/** A literal Entra object id, parsed. */
export const oidOf = (raw: string): EntraObjectId => unwrap(parseEntraObjectId(raw));

export const guidArb = fc.uuid().map((u) => u.toLowerCase());
export const oidArb = guidArb.map((g) => unwrap(parseEntraObjectId(g)));
export const principalArb = fc.tuple(guidArb, guidArb).map(([oid, tid]) => unwrap(parseEntraPrincipal({ oid, tid })));
export const realmSubArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/).map((s) => unwrap(parseRealmSubject(s)));

/** The teams the generators draw from. */
export const TEAMS = ["sales", "ops", "marketing", "legal"] as const;
export const teamArb: fc.Arbitrary<Team> = fc.constantFrom(...TEAMS).map(markTeam);

/** A gate's node id. */
export const nodeIdArb: fc.Arbitrary<NodeId> = fc.stringMatching(/^[a-z][a-z0-9_-]{0,15}$/).map(nodeId);
/** A Teams activity id. */
export const activityIdArb: fc.Arbitrary<TeamsActivityId> = fc
  .stringMatching(/^[A-Za-z0-9:-]{1,24}$/)
  .map((s) => unwrap(parseTeamsActivityId(s)));
/** A Telegram user id, over the whole range Telegram uses (at most 52 bits). */
export const telegramUserIdArb: fc.Arbitrary<TelegramUserId> = fc.integer({ min: 1, max: 2 ** 52 - 1 }).map((id) => unwrap(parseTelegramUserId(id)));
/** Telegram's id of one button press. */
export const telegramPressIdArb: fc.Arbitrary<TelegramPressId> = fc.stringMatching(/^[0-9]{1,24}$/).map((s) => unwrap(parseTelegramPressId(s)));
/** A decision time. */
export const atArb: fc.Arbitrary<EpochMs> = fc.nat({ max: 2 ** 40 }).map(epochMsOf);

/** The team whose run admits every caller here but a team credential. */
const ADMITTING_TEAM: Team = markTeam("sales");

/**
 * The team whose run admits `request`'s caller: a team credential's own team
 * (it decides only its own team's runs), else ADMITTING_TEAM (every other
 * caller the suites build may run any team's DAG).
 */
const admittingTeamOf = (request: ApprovalRequest): Team =>
  request.channel === "http" && request.identity.kind === "team" ? request.identity.team : ADMITTING_TEAM;

/**
 * The decide attempt `request` is, as the service obtains one: approvalAttemptOf
 * at a run `owner` owns. The DecideAttempt brand leaves no other way to build
 * one, so a request `owner` does not admit is a broken fixture.
 */
export const decideAttemptOf = (request: ApprovalRequest, owner: Team): DecideAttempt => {
  const attempt = approvalAttemptOf(request, owner);
  if (attempt.kind !== "decide") throw new Error("an admitted caller's request is a decide attempt");
  return attempt;
};

/** The decide attempt `request` is at the run of the team that admits its caller. */
export const admittedAttemptOf = (request: ApprovalRequest): DecideAttempt => decideAttemptOf(request, admittingTeamOf(request));

/**
 * The attempt `request` is, branched as the service branches on the run it
 * loads: approvalAttemptOf at a run `owner` owns, unknownRunAttemptOf when the
 * store holds no run (`owner` undefined). The one place a test with a
 * possibly-absent owner reaches the decisions, so no `Team` parameter is ever
 * handed `undefined`.
 */
export const attemptAtRunOf = (request: ApprovalRequest, owner: Team | undefined): ApprovalAttempt =>
  owner === undefined ? unknownRunAttemptOf(request) : approvalAttemptOf(request, owner);
