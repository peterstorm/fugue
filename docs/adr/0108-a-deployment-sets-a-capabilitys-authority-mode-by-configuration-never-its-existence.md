# ADR-0108: A deployment sets a capability's authority mode by configuration, never its existence

## Status
Accepted (2026-12-06). Closes issue #80 item 4. Amends [ADR-0094](0094-per-capability-authority-mode-no-user-exchange.md): "a deployment adds one through a data catalog" no longer holds for the built-in capabilities, which a deployment can now mark `delegated` with the `CAPABILITY_AUTHORITY` key. ADR-0094's single catalog, single reader (INV-2) and no-default rule stand. Amended by [ADR-0133](0133-turning-delegation-off-never-stops-the-host-from-starting.md): a host that cannot delegate starts with a warning.

## Context

The authority mode is part of a capability's definition (ADR 0094). The code catalog marks all three built-in capabilities `app`. Before this ADR, a deployment could change a mode only by writing an embedder: its own entry point passing `createHost` a whole catalog as data (`HostDeps.capabilityCatalog`). The live e2e kit did exactly that, with a script of its own.

The live run of issue #80 item 6 (2026-12-06, [live e2e kit](../../examples/live-e2e/README.md#microsoft-365-mail-and-sharepoint)) found that under the Entra Agent ID model, SharePoint and Exchange refuse the agent identity's app-only token with 401, but accept its on-behalf-of token. A deployment on that model can therefore use `msgraph:mail.send` and `msgraph:sites.read` only delegated. With the stock host binary it could not use them at all.

Two facts bound the design. A capability is code: its handle type is bound to its name (`capability-scope.ts`) and its resource to its adapter, so configuration can never add a capability or move one to another resource. And INV-2 makes the catalog the only owner of a mode: admission, the mint path, the resume-time drift check (ADR 0105, 0106) and the manifest all read the same parsed catalog.

## Options Considered

1. **Code only, as before.** A deployment that needs delegated mode writes an embedder.
   - Nothing new to review, but every such deployment forks an entry point, and a stock binary cannot serve mail or SharePoint under Agent ID.
2. **A whole catalog as configuration.**
   - It can name a capability no code implements, or change a capability's resource. Those are product facts, and the faults would surface at mint time, not at boot.
   - It is also a second catalog source beside the code catalog.
3. **An override of mode and permissions only.** One key, applied over the catalog the boot selects, before the catalog is handed to anything.
4. **A mode chosen per DAG.** DAG authors would choose the authority their own code runs under; INV-2 exists to prevent that.

## Decision

Option 3.

- **The key.** `CAPABILITY_AUTHORITY` is a JSON object of capability name → `{"authority": "app"}` or `{"authority": "delegated", "permissions": [...]}`.
  - Unset, the catalog's own modes stand. There is no default and no "auto" mode: each override states its mode (FR-005).
  - The key is global per deployment, never per agent: the catalog is per capability, and INV-2 has one owner.
- **One grammar, one boot refusal.**
  - Config reads only that the value is a JSON object.
  - At boot, `loadCapabilityCatalog` parses the object's entries with the catalog's own reader of mode and permissions (`grantFrom` in `capability-catalog.ts`). `overrideAuthority` then applies them.
  - An entry is refused `capability-catalog-invalid`, naming every fault and never a value, in these cases:
    - it names a capability the catalog does not define (`override-uncatalogued`);
    - it sets any field other than `authority` and `permissions` (`override-field-forbidden`; the resource stays the catalog's);
    - it breaks the mode and permissions grammar (`authority-missing`, `authority-unknown`, `permissions-missing`, `permissions-malformed`, `permissions-not-delegated`).
- **An override replaces the grant whole.**
  - A delegated override names its own permissions (ADR 0106): never inherited from the catalog, never `.default`.
  - An app override keeps none.
  - The catalog that results is the one every reader sees, so INV-2 keeps one owner. The manifest publishes the effective mode and permissions. A suspended run admitted under the other mode fails `authority-changed` or `permissions-changed` at its next slice (ADR 0105, 0106).
- **A contradiction is a boot warning.** On a brokered host, an override can mark a capability delegated while delegation is not wired. The host starts and warns, naming the capabilities and the keys that would wire delegation, and a user's new run needing one is refused `delegation-unconfigured`. This ADR first refused the boot here; [ADR-0133](0133-turning-delegation-off-never-stops-the-host-from-starting.md) changed that, because it also stopped an operator from turning delegation off.
- **Unbrokered hosts ignore it.** A host without `REALM_JWT_ISSUER` brokers nothing. Its one boot warning names `CAPABILITY_AUTHORITY` among the keys it ignores.
  - A malformed override still refuses the boot there, as a malformed embedder catalog does.

## Consequences

**Positive:**
- A stock binary serves the built-in capabilities delegated. Under Agent ID that is what makes mail and SharePoint usable at all.
- Onboarding a capability for delegation (issue #80 item 2) becomes: consent its permissions, then set one key.
- The e2e kit no longer needs its own entry point: that script is deleted, and `run-host.sh` sets `CAPABILITY_AUTHORITY` from what `provision-delegation.sh` recorded.
- Every mistake in the key's own content is a boot refusal that names it, never a runtime surprise.

**Negative:**
- A capability's mode can now differ between deployments of the same code. The manifest is where a client learns which mode applies; the code catalog no longer says it for every deployment.
- Changing the key fails in-flight HITL runs admitted under the old mode at their next slice, as any catalog change does (ADR 0105).
- It is one more identity key to document, review and keep consistent with the delegation keys.
