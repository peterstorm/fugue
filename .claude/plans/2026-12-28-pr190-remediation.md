# PR #190 remediation

Source review: `pr190-r1`. One critical survived the panel (3 of 3 upheld it). Of the 19 advisories, 18 are accepted and one is deferred.

## Critical

### `comment-analyzer-1`: repaired, group `group.one-spelling-of-a-bot`

- Root cause: the config kept `BOT_APP_ID` as an unparsed string, so each reader chose its own rule for letter case. The startup check ignored case, and the token verifier compared it exactly.
- Invariant: a bot id is one canonical value everywhere, so two readers cannot disagree about whether two ids are the same bot.
- Repair: `BOT_APP_ID` and `FUGUE_TEAMS_BOT_APP_ID` are parsed as application ids in the config, and `appId` is an `EntraClientId` from there to the verifier.
- Siblings: `FUGUE_TEAMS_BOT_APP_ID`, repaired in the same way. The registry's `teamsBotAppId` was already parsed.
- Check: `project:host-test`. Historical RED: "the worker verifies clicks for a BOT_APP_ID written in capitals in the spelling Microsoft sends" fails on the reviewed code.
- Behaviour change: a `BOT_APP_ID` that is not a GUID refuses the boot. It is in the changelog and in ADR-0132.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | Same defect as the surviving critical; repaired with it, by parsing BOT_APP_ID to its canonical spelling in the config. |
| silent-failure-hunter-1 | accepted | classifyJoseError treats jose's generic error and an invalid key set as unavailable; 500, HTML and a malformed key set are tested. |
| silent-failure-hunter-2 | accepted | Every refusal is logged with its reason, never the token. |
| pr-test-analyzer-1 | accepted | authenticateTeamsBot is a required dependency, so dropping the wiring does not compile. |
| pr-test-analyzer-2 | accepted | createSpawnConfigView moved to registry-view.ts and is tested through composeSpawnEnv. |
| pr-test-analyzer-3 | accepted | Tested with four key faults, for a registered and an unregistered bot; one answer. |
| type-design-analyzer-1 | accepted | Same defect as the surviving critical; repaired with it, by parsing BOT_APP_ID to its canonical spelling in the config. |
| type-design-analyzer-2 | accepted | Parsed as an application id in the config. |
| type-design-analyzer-3 | accepted | The port returns a bot only once the token is verified for it; the unverified claim stays private to verify.ts. |
| type-design-analyzer-4 | accepted | The audience is an EntraClientId everywhere. |
| comment-analyzer-2 | accepted | The behaviour changed so that the statement holds: the token is verified before the lookup, and a key outage is 503 for every bot. |
| comment-analyzer-3 | accepted | ADR-0132 names the realm's keys as the earlier outbound call and login.botframework.com as the new one. |
| comment-analyzer-4 | accepted | The header names the Teams path with its 401 and 503. |
| comment-analyzer-5 | accepted | The header says when jose is loaded now. |
| architecture-tech-lead-1 | accepted | Same defect as the surviving critical; repaired with it, by parsing BOT_APP_ID to its canonical spelling in the config. |
| architecture-tech-lead-2 | deferred | Sound, but the fix edits redis-registry-adapter.ts, whose createRedisTenantRegistry is 261 lines. The Change Gate refuses any change to that file until the function is split, and splitting the registry's mutation gate is a change of its own, not part of a click fix. |
| code-simplifier-1 | accepted | Same defect as the surviving critical; repaired with it, by parsing BOT_APP_ID to its canonical spelling in the config. |
| code-simplifier-2 | accepted | One search, ownedByAnother over a list; each caller words its own error. |
| code-simplifier-3 | accepted | The test uses createInMemoryTokenStore. |

Disposition publication (`pr190-p2`, which corrects `pr190-p1` for `architecture-tech-lead-2`):

```json
{"locator": "/home/peterstorm/dev/agentic/fugue-teams-multi-tenant/.claude/reviews/review-and-fix-runs/pr190-p2", "runId": "pr190-p2", "dispositionDigest": "e60a9be30dec7523b7bd54535234d4ceb87eb70aed4ab9399758bcc501d970bd"}
```

## Validation

Full host suite in four parts, types, lint, docs checks, and the Change Gate with `--fix`.
