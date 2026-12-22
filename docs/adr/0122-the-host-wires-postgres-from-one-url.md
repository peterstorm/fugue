# ADR-0122: The host wires Postgres from one URL, and its DAGs share the role

## Status
Accepted (2026-12-22).

## Context

`@fuguejs/pg` has been published since the first release, but the host never registered it: a DAG that declares `requires: ["db"]` failed the boot capability check. The first DAG that writes, an approved call list in `fugue-dags`, needs a place to write to that can refuse a duplicate. A database with a unique constraint is that place (ADR-0118).

The host's other optional sources, `documents` and `oracle`, only read. This one writes, so who may use it matters more.

## Options Considered

1. **One URL per host.** `POSTGRES_URL` registers `db`, as `ORACLE_CONNECT_STRING` registers `oracle`. Every DAG on the host shares the database role.
2. **One URL per team**, chosen by the DAG's `fugue.yaml`. DAGs are kept apart inside one host, but capabilities are built once at boot and are the same for every DAG, so this needs a new axis in the host. No deployment needs it yet.
3. **A capability per table**. The narrowest, but each DAG's domain would move into the host.

## Decision

Option 1. The boundary between teams stays the one the host already has: a process per tenant. A tenant's own secrets file sets its `POSTGRES_URL`.

The URL is parsed once into what the driver dials and what a log line may show. A password with an unescaped `/`, `?` or `#` can make part of itself read as the host or database, so such a URL is refused, and the refusal does not repeat it. The driver lets `host`, `port`, `user` and `password` query parameters override the URL, so the log line could name one server while writes went to another; a URL with one is refused too.

## Consequences

- On a single-tenant host, any DAG that is merged can write with that role. Grant the role only the tables its DAGs need.
- A `POSTGRES_URL` in the platform secret of a multi-tenant host reaches every worker. The deployment guide warns against it; nothing refuses it.
- The host does not start when the database is unreachable, as with every other configured capability.
- A lost connection is `transient`, so a write may run again. ADR-0118 makes a node that declares `writes` say why that is safe. The framework cannot see what SQL a node runs, so a node that writes without declaring it is not asked.
- The host does not create tables. The team that owns the DAG owns its schema.

## Related

[ADR-0051](0051-extensible-capability-registry.md) (the capability registry), [ADR-0118](0118-an-effect-says-what-happens-when-it-runs-twice.md) (safe writes).
