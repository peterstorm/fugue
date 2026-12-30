/** Who may decide a review in Telegram (ADR-0138): the list, by user id and team, and nothing else. */

import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { canAccessDag, markTeam } from "../../domain/auth.js";
import { parseTelegramApprovers } from "../../domain/telegram-settings.js";
import { telegramPresserIn } from "../identity.js";
import { telegramUserIdArb, unwrap } from "./fixtures/identity-generators.js";

test("a listed user approves for exactly the teams listed, and anybody else for none", async () => {
  const teamsArb = fc.uniqueArray(fc.constantFrom("sales", "ops", "legal"), { minLength: 1 });
  await fc.assert(fc.property(telegramUserIdArb, telegramUserIdArb, teamsArb, fc.constantFrom("sales", "ops", "legal"), (listed, other, teams, probe) => {
    const approvers = unwrap(parseTelegramApprovers({ [String(listed)]: teams }));
    const presser = telegramPresserIn(approvers, listed);
    expect(presser.kind === "telegram-approver" && canAccessDag(presser, markTeam(probe))).toBe(teams.includes(probe));
    if (other !== listed) expect(telegramPresserIn(approvers, other)).toEqual({ kind: "unlisted", telegramUserId: other });
  }));
});
