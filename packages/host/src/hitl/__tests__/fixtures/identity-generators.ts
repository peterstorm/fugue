/**
 * The identity generators the HITL tests share: every value is built through
 * the production parser that is its only builder (parseEntraObjectId,
 * parseEntraPrincipal, parseRealmSubject, markTeam), so a generator cannot
 * produce a value those parsers would refuse, and the suites cannot drift
 * apart on what a valid object id, principal, realm subject or team is.
 */

import * as fc from "fast-check";
import type { Result } from "@fuguejs/framework";
import { markTeam } from "../../../domain/auth.js";
import type { Team } from "../../../domain/auth.js";
import { parseEntraObjectId } from "../../../domain/entra-guid.js";
import { parseEntraPrincipal, parseRealmSubject } from "../../../domain/jwt-validation.js";
import type { EntraObjectId } from "../../../domain/run-authority-contract.js";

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
