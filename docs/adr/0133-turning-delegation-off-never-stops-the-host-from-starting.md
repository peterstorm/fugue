# ADR 0133: Turning delegation off never stops the host from starting

## Status
Accepted (2026-12-29). Amends [0108](0108-a-deployment-sets-a-capabilitys-authority-mode-by-configuration-never-its-existence.md): marking a capability delegated on a host that does not delegate is now a warning, not a refused boot.

## Context

The runbook has two emergency steps. Unsetting `ENTRA_AGENT_IDENTITIES` (or `ENTRA_TENANT_ID`) and rolling the workers stops all Entra access. Unsetting `DELEGATED_SCOPE` stops delegated runs only. Both were rehearsed for the first time on 2026-12-29, in a test tenant, and neither worked on a deployment that marks a capability delegated.

ADR-0108 refuses the boot when `CAPABILITY_AUTHORITY` marks a capability delegated and the host cannot delegate. So the new workers did not start. In a rolling deployment the old ones then stay up, still holding the access the operator is trying to remove. The refusal was meant to catch a setup mistake early. It cannot tell that mistake from an operator stopping delegation on purpose, because the configuration is the same.

The message advised marking the capability `app`. That is not a safe way out: the next run would act with the agent's own rights, which are usually wider than one user's.

The same rehearsals changed an agent's Entra identity while a run waited for review. The runbook says such a run parks until its initiator re-authorizes. It failed for good instead. Entra answers the refresh with `invalid_client` and code 7000110, and the host reads `invalid_client` as its own configuration being wrong.

## Decision

- **A host that cannot delegate always starts.** When a capability is marked delegated, it logs one more warning at startup that names the capabilities and the keys that are not set. This holds for a dark Entra leg and for a dark delegation leg.
- **Nothing falls back.** The capability stays delegated. A user's new run that needs it is refused `delegation-unconfigured` (503), naming the missing keys, and the DAG's manifest says so before anyone tries. The host never uses the agent's own authority in its place.
- **Code 7000110 on a refresh means re-authorization.** The run parks with reason `refused`, and completes once its initiator has re-authorized as the agent's current identity. On any other grant the code is still a configuration fault, since no stored credential is involved.

Rejected: a separate key for the emergency stop, which would let the boot refusal stay. It would be one more setting to know about in an emergency, and unsetting the others would still stop the host from starting.

Rejected: recording the Entra identity with the stored credential, and comparing before the refresh. It would work without knowing the code, but it changes the stored record for something Entra already answers clearly.

## Consequences

- Both emergency steps work as the runbook describes.
- A deployment that forgets a delegation key now starts. The mistake shows in the startup log, in the manifest and in the first delegated run, no longer as a failed start.
- A delegated run already waiting for review fails for good (`authority-unconfigured`) if it is approved while delegation is off, and its stored credential is deleted. The startup warning says so. To keep such runs, do not approve them until delegation is back on.
- Broken values still refuse the boot: a capability the catalog does not have, a bad permission, or an Entra leg that has both `ENTRA_TENANT_ID` and `ENTRA_AGENT_IDENTITIES` set but is incomplete or inconsistent.
- Microsoft's public list of error codes does not have 7000110. If its meaning changed, the worst case is a run that waits for a re-authorization that is then refused with the real reason. The host logs the codes of every refused refresh (`entra-refresh-refused`), because the parked run says only `refused`.
