# ADR-0128: Entra groups decide who approves in Teams

## Status
Accepted (2026-12-26). Extends [0060](0060-hitl-suspend-resume-primitive.md).

## Context

A click on a review card in Teams carries only the clicker's Entra object id. The host found the teams that person approves for in `HITL_APPROVER_TEAMS`, a list in its configuration, read once at boot. Every joiner, leaver or team move needs a new value and a restart, and a forgotten entry keeps a person's right to approve.

Two sources of truth could replace the list:

1. **Entra groups.** Asked of Microsoft Graph with the object id the click carries.
2. **The realm's team roles**, which the review page and the HTTP routes already use. A click has no realm token, so the host would need administrator access to the realm to look the person up, and the realm only knows people who have signed in there.

## Decision

- **`HITL_APPROVER_GROUPS` maps an Entra group to the teams its members approve for.** It replaces `HITL_APPROVER_TEAMS`; setting both refuses the boot, because the list would keep a right that leaving the group takes away. The list keeps working for hosts that cannot use groups.
- **Each click asks Graph which of these groups the clicker is in**, nested groups included (`checkMemberGroups`). The issue proposed a short cache. There is none: clicks are rare, the call takes about a tenth of a second, and a cache would only keep a removed person's right longer.
- **The bot's own app asks**, with the credential it already has. It needs the application permissions `GroupMember.Read.All` and `User.ReadBasic.All`, the least Microsoft documents for this call, with an administrator's consent.
- **The bot must sign in at its own tenant.** The shared Bot Framework sign-in gives no token for a tenant's directory, so without a `BOT_TOKEN_URL` that names one tenant, by id or domain name, the host refuses to boot.
- **When Graph cannot answer, nothing is decided.** The clicker is asked to try again, and to tell whoever runs the service if it keeps happening; the log names the reason. A token that Graph refuses is not used again. This is neither a refusal nor an approval, so it leaves no approval attempt in the audit.
- **A wrong map refuses the boot:** a key that is not a group's object id, a group without a team, or an empty map. In the list, a key that names nobody only logs a warning.
- What follows is unchanged: the same `canAccessDag` check against the run's team, and the same refusal for everyone else.

## Consequences

- Taking a person out of the group takes the right away within seconds, without a restart, but not at once. Graph's copies do not change together: in the trial tenant it gave the old answer now and then for about six seconds after a change, and a click in that time was approved. Microsoft promises no limit.
- Approving in Teams now depends on Graph. While it is down, reviews can still be decided over HTTP or on the review page.
- The app may read every group membership and every user's basic profile in the tenant. Who holds the bot's credential can too. That is the cost of not keeping the list.
- After consent, Entra can hand out a token without the new permission for up to an hour. Clicks are answered "could not be checked" until then, and the log names the permissions.
- A group with hidden membership is not reported without a further permission, so its members are refused.
- Graph leaves out a group that does not exist without saying so. A wrong but well-formed id, or a deleted group, lets nobody approve, and the log only says that the person is unmapped.
- The host does not check whether an account is disabled. A disabled person cannot sign in to Teams, but a session that is still open may outlive the change for a while. Taking them out of the group is what ends the right.
- The review page still uses the realm's `teams` claim. If the realm fills that claim from the same groups, the two agree.
- Only the worldwide Microsoft cloud is supported, as for the bot itself.
