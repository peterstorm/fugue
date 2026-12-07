# ADR-0109: A delegating agent is onboarded by one command that makes Entra match the host configuration

## Status
Accepted (2026-12-06). Closes issue #80 item 2. Builds on [ADR-0106](0106-a-delegated-capability-requests-exactly-the-permissions-its-catalog-entry-names.md) (a delegated credential requests exactly its capability's permissions) and [ADR-0108](0108-a-deployment-sets-a-capabilitys-authority-mode-by-configuration-never-its-existence.md) (a deployment marks a capability delegated with `CAPABILITY_AUTHORITY`).

## Context

Delegated mode needs four things in Entra for each agent that delegates (runbook §11):

- its delegated audience application exposes the delegated scope, admin consent only, and issues v2 tokens;
- exactly the allowlisted clients are pre-authorized for that scope (D4);
- the delegated permissions on-behalf-of requests, plus Graph `offline_access`, are admin-consented to the audience's service principal;
- under Agent ID, those permissions are declared inheritable on the blueprint, because an agent identity cannot take consent itself (AADSTS82014).

Until now these were six manual portal steps, or the live e2e kit's `provision-delegation.sh`. That script hard-coded each agent's permissions in a `case` statement. Nothing checked that Entra matched what the host would request, so a missing consent surfaced as a refused run, and an extra one was never noticed.

Two questions were open: what a capability should be delegated with, and how an administrator makes Entra hold it.

## Options Considered

**Permissions:**
1. **Free choice per deployment.** `CAPABILITY_AUTHORITY` names any permission in the grammar. Simple, but `msgraph:sites.read` delegated `Sites.ReadWrite.All` would request, and hold, write rights for a handle that only reads. Item 3 of #80 narrowed the token to the capability's permissions; this would widen it again by configuration.
2. **A fixed permission per capability.** Safe, but it forbids legitimate narrower or wider choices the handle can use: `Sites.Selected` instead of `Sites.Read.All`, or `Mail.Send.Shared` for a shared mailbox.
3. **A bound per built-in capability.** It names the standard permissions (the least the handle needs) and every permission the handle can use. The grammar refuses any other.

**Onboarding:**
1. **A runbook of portal steps.** Error-prone, and nothing verifies the result.
2. **Promote the kit's script.** It is bash over `az rest`, hard-codes the permission set, and cannot be unit-tested.
3. **A command that reads the host's own configuration** and makes Entra agree with it, through a pure planner tested without Entra.

## Decision

Permissions option 3, onboarding option 3.

**Delegable permissions.** `DELEGABLE_PERMISSIONS` in `capability-catalog.ts` is typed over `CatalogScope`, so a new built-in capability without a bound does not compile:

| Capability | Standard | Permitted | Why |
|---|---|---|---|
| `msgraph:mail.send` | `Mail.Send` | `Mail.Send`, `Mail.Send.Shared` | posts `/users/{from}/sendMail`: as the user, or from a mailbox the user may send as |
| `msgraph:sites.read` | `Sites.Read.All` | `Sites.Read.All`, `Sites.Selected` | reads `/sites/{id}`: every site the user can read, or only those also granted to the agent |
| `dynamics:read` | `user_impersonation` | `user_impersonation` | Dataverse's only delegated permission |

- Delegated, "All" never exceeds the user's own rights. It means every site or record this user can already reach.
- The catalog grammar (`grantFrom`) refuses a delegated built-in capability naming any other permission. The refusal is `permissions-beyond-capability`, at boot, as `capability-catalog-invalid`. It applies to a catalog entry and a `CAPABILITY_AUTHORITY` override alike.
- A capability only an embedder's catalog defines has no bound here: its permissions are the product's own.

**The onboarding command.** `fugue-onboard-agent` (`packages/host/src/main-onboard-agent.ts`, wired in `onboard-agent-wiring.ts`) is the one admin step per agent.

- **What it reads.** It runs with the host's own environment and reads only the keys onboarding needs, through the host's own field parsers (`parseOnboardingConfig`): no custody key and no realm credential.
- **What it derives.** For each selected agent it derives the target from that configuration:
  - the directory, through `planEntraDirectory`;
  - the delegated audience, through `delegatedAudienceFor`;
  - the delegated capabilities and their permissions, through the catalog with `CAPABILITY_AUTHORITY` applied.
- **How it plans.** `planOnboarding` (`packages/host/src/domain/agent-onboarding.ts`, pure) compares the target with what Entra holds. It returns the changes that make the two agree, in the order they must be applied, or the faults that stop it: a missing audience application first (no other fault is reported without it), then a missing principal and every permission a resource does not publish.
- **Check and apply.** Without `--apply`, the command reports the plan and changes nothing. It exits 3 when Entra disagrees, so it can run as a deployment check. With `--apply`, it writes the plan in order, then reads Entra and plans again, never retrying a write blind. Each round waits first, then reads and replans, until the plan is empty, for a bounded number of rounds. Another round follows when:
  - Graph did not answer a write, or throttled or failed (429, 5xx);
  - Entra refused a reference to an object it is still replicating (400, 404, 409, 412).

  Any other refusal, such as a 403, stops that agent at once, naming what was already written; under `--all` the other agents still run. Every round's plan is made against a fresh read, so a change that landed is written again only while a read still lags it; it then sets what Entra already holds, or is refused as lag and reconciled. A write Graph did not clearly answer (no answer, or a 5xx) is reported apart, as possibly landed, until a read shows Entra agreeing; a change whose read before its write failed sent nothing. A change to a collection Graph replaces whole (scopes, pre-authorizations, required access) reads the application just before writing and sets only the managed part, so an entry another administrator added since the plan survives. The cost of treating a 400 as lag is that a 400 that is not lag fails only once the rounds run out.
- **Repeatable.** A directory that agrees plans nothing, so running the command again changes nothing.
- **Exact consent.** On Graph and Dataverse, consent and inheritance are made exact: a permission the configuration does not name is removed, and a consent one user gave for themselves is revoked. Other resources, and app roles (app mode's), are left as they are.
- **Offboarding.** `--offboard` withdraws a delegation the configuration no longer names: pre-authorizations, consent and inheritance are removed, and the scope is disabled. It refuses an agent the configuration still delegates for, and `--all --offboard` refuses a configuration that delegates nothing for any agent, the likeliest sign of a missing `CAPABILITY_AUTHORITY` (offboarding every agent then takes naming each).
- **Every agent.** `--all` plans every agent of the directory, each by what the configuration says of it. An agent that delegates nothing is planned as offboarding and only checked, so a delegation left behind is reported (exit 3) but withdrawn only by `--offboard --apply`: a mistyped `CAPABILITY_AUTHORITY` must not offboard every agent at once.
- **The catalog.** The command reads the targets through the same catalog the host boots with. The binary loads the code catalog; an embedder with its own calls `runFugueOnboardAgent({ catalog })` and must not use the binary. An agent assigned a capability the loaded catalog lacks is refused, because onboarding for a different catalog would strip what that capability delegates; a built-in capability the embedder's catalog redefines cannot be detected this way, which is why the binary is not for embedders.
- **Credentials.** It acts with an Entra administrator's Graph token: `GRAPH_ACCESS_TOKEN`, or the Azure CLI's. It refuses a token issued for another tenant than `ENTRA_TENANT_ID`, or one expiring within 4 minutes, and never prints it. It checks the token again before each agent (asking the Azure CLI again, which renews 5 minutes before expiry), so no agent's run starts on a token about to expire. The Graph adapter accepts only a token that check produced, follows no redirect, and follows a next page only on the Graph origin.

## Consequences

**Positive:**
- A new delegating agent needs one step: mark its capabilities delegated in `CAPABILITY_AUTHORITY`, then run `fugue-onboard-agent --agent <id> --apply`.
- What Entra consents is exactly what the host requests. A permission added by hand is removed on the next run, and the check reports it first.
- No configuration can widen a built-in capability's token beyond what its handle can use.
- The live e2e kit onboards through the same command (`provision-delegation.sh`), under the configuration its host boots with (`host-env.sh`), so the production step is exercised live. On the trial tenant (2026-12-06) it converged all three agents under both models, repaired drift (a widened consent, a withdrawn inheritance, a missing pre-authorization), offboarded and re-onboarded an agent, and the delegated SharePoint and mail runs passed afterwards.

**Negative:**
- Exactness removes consent added for other purposes on the audience's principal on Graph or Dataverse. The audience is the agent's own app or blueprint, so nothing else should depend on it.
- The command needs a Graph token able to write applications, delegated permission grants and blueprint inheritable permissions. Inheritable permissions exist only in Graph beta (Agent ID preview).
- Changing a built-in capability's bound is a code change, by design.
