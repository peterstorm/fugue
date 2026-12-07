# ADR-0106: A delegated capability requests exactly the permissions its catalog entry names

## Status
Accepted (2026-12-06). Amends [ADR-0095](0095-delegated-continuation-run-bound-custody.md): the on-behalf-of and refresh grants ask for the capability's permissions, not `<resource>/.default`. Amends [ADR-0105](0105-a-resume-slice-fails-closed-when-the-admitted-authority-drifted-from-the-boot-catalog.md): drift gains `permissions-changed`.

## Context

A delegated capability's credential is minted on behalf of the user who
started the run (ADR 0095): the host exchanges the user's token on-behalf-of
once, seals the refresh credential in custody, and redeems it for each
delegated capability the run reaches. Until now both grants asked Entra for
`<resource>/.default`.

`.default` means "every delegated permission this client has been consented
for at this resource". The credential a `msgraph:sites.read` node receives
therefore also carried `Mail.Send` whenever the agent's blueprint (or app) had
been consented for it, for any other capability or any other DAG. A node is
narrowed to its capability by the handle it is given, but the credential under
the handle could do more than the capability declares. Entra intersects the
user's own rights with what is consented, never with what the step needs.

Issue #80 item 3 asked for exact scopes. An app credential cannot be narrowed
this way: client credentials accept only `.default`, so application
permissions stay whatever the agent was granted.

## Options Considered

1. **Keep `.default`.** Nothing to configure, but the credential is as broad
   as the agent's consent at the resource, and consent accumulates as the
   agent gains capabilities.
2. **One permission list per resource, in configuration.** Narrower than
   `.default`, but still shared by every capability at that resource: a read
   capability and a send capability at Graph would carry each other's
   permission. It also adds a second table beside the catalog that can
   disagree with it.
3. **Each delegated catalog entry names its permissions.** The catalog already
   owns a capability's mode and resource (AD-2, INV-2); the permissions are
   the third fact about what the capability is allowed to do.

## Decision

Option 3.

- `CapabilityDefinition` is a union. A `delegated` entry requires
  `permissions`: at least one delegated permission as Entra names it
  (`Mail.Send`, `Sites.Read.All`, `user_impersonation`). An `app` entry may
  not name any. `parseCapabilityCatalog` refuses the host at boot otherwise:
  - `permissions-missing`: a delegated entry with no permissions, or an empty
    list;
  - `permissions-malformed`: not a list of strings, a permission outside
    the grammar of Entra permission names (a letter or digit, then letters,
    digits, `.`, `_` or `-`; so whitespace, `/`, a resource prefix and
    `.default` are refused), or an OpenID Connect scope (`openid`, `profile`,
    `email`, `offline_access`, in any case), which the host adds itself where
    it needs one;
  - `permissions-not-delegated`: permissions on an app entry, which would
    narrow nothing.
- The list is parsed once into `DelegatedPermissions`, sorted and without
  repeats, so equal lists are equal element by element.
- The on-behalf-of exchange asks for `<resource>/<permission>` for each
  permission of the capability it is made for, plus `offline_access`. Each
  refresh asks for the permissions of the capability being redeemed. Neither
  asks for `.default`. The resource prefix comes from the gate's audience,
  so a capability cannot request another resource's permission.
- The permissions are part of the delegated access entry admission persists
  with the run. The custody cell redeems with the permissions the run was
  admitted with, not the live catalog's.
- The resume-slice drift check (ADR 0105) gains `permissions-changed{from, to}`
  for a capability delegated both at admission and now whose permissions
  differ. A resumed run never requests permissions nobody admitted it for.
- The DAG manifest publishes each delegated capability's permissions, so the
  operator who consents for an agent's blueprint can read what to consent.

## Consequences

**Positive:**
- A delegated credential carries only the permissions its capability
  declares, whatever else the agent has been consented for at that resource.
- Consent can grow with the catalog without widening existing capabilities.
- The manifest states what each delegated capability needs, which is what the
  per-agent onboarding of issue #80 item 2 needs.

**Negative:**
- A delegated catalog entry must now name its permissions. A catalog written
  before this ADR is refused at boot until it does (unshipped: only the live
  e2e kit had one).
- A persisted delegated access without permissions no longer parses
  (`access-corrupt`). Runs suspended across the upgrade with delegated
  capabilities fail and must be restarted.
- Changing a delegated capability's permissions fails every suspended run that
  was admitted with the old list, as other drift does.
- The establishing exchange is made for the first delegated capability's
  permissions only. The refresh credential it yields is redeemed for the other
  delegated capabilities' own permissions, which Entra grants when the agent
  is consented for them. A missing consent surfaces at that redeem, after the
  run started. Entra answers it with AADSTS 65001 or 82014, which the host
  classifies on the refresh as on the exchange:
  `unconfigured{delegated-permission-consent}`, an operator fault that fails
  the run and keeps the run's custody. Classifying it as a refused refresh
  would revoke custody and ask the user to re-authorize, which repeats the
  exchange for the first capability and never fixes the consent (amended
  2026-12-07, review of #82 and #85).
