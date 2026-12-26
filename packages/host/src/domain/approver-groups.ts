/** Which Entra groups may approve for which fugue teams (`HITL_APPROVER_GROUPS`, ADR-0128). */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { canonicalTeam } from "./auth.js";
import type { Team } from "./auth.js";
import { parseEntraGroupId } from "./entra-guid.js";
import { nonEmpty } from "./primitives.js";
import type { Brand, NonEmptyArray } from "./primitives.js";
import type { EntraGroupId } from "./run-authority-contract.js";

/** At least one group, each with at least one team; built only by `parseApproverGroups`. */
export type ApproverGroups = Brand<ReadonlyMap<EntraGroupId, NonEmptyArray<Team>>, "ApproverGroups">;

/** One group as configured, or why it cannot be used. */
const parseEntry = ([key, names]: readonly [string, readonly string[]]): Result<readonly [EntraGroupId, NonEmptyArray<Team>], string> => {
  const group = parseEntraGroupId(key);
  if (!group.ok) return err(`'${key}' is not an Entra group's object id (a GUID)`);
  const teams = nonEmpty(names.map(canonicalTeam));
  return teams === undefined || teams.some((team) => team === "") ? err(`'${key}' must name at least one team, and no blank one`) : ok([group.value, teams]);
};

/** The whole map, or every entry's refusal: a mistyped group would silently let nobody approve. */
export const parseApproverGroups = (raw: Readonly<Record<string, readonly string[]>>): Result<ApproverGroups, string> => {
  const entries = Object.entries(raw).map(parseEntry);
  if (entries.length === 0) return err("must name at least one group");
  const refused = entries.flatMap((entry) => (entry.ok ? [] : [entry.error]));
  if (refused.length > 0) return err(refused.join("; "));
  const groups: ReadonlyMap<EntraGroupId, NonEmptyArray<Team>> = new Map(entries.flatMap((entry) => (entry.ok ? [entry.value] : [])));
  return groups.size === entries.length ? ok(groups as ApproverGroups) : err("names one group twice, in different letter case");
};

/** The teams of every mapped group in `memberOf`; a group the map does not hold adds none. */
export const teamsOfGroups = (groups: ApproverGroups, memberOf: ReadonlySet<EntraGroupId>): readonly Team[] =>
  [...groups].flatMap(([group, teams]) => (memberOf.has(group) ? teams : []));
