# @fuguejs/pg

PostgreSQL capability adapter for Fugue workflows.

## Installation

```bash
bun add @fuguejs/pg pg zod
```

`pg` and `zod` are peer dependencies — `pg` provides the connection pool,
`zod` the schemas every `query`/`queryOne` call validates against.

## Usage

### On the Fugue host

Set `POSTGRES_URL`; the host registers this adapter as `db`. See the host's
deployment guide.

### Register it yourself

```ts
import { createPgAdapter } from "@fuguejs/pg";

const pgHandle = createPgAdapter({
  connectionString: process.env.DATABASE_URL!,
  poolSize: 20,
  statementTimeoutMs: 15_000,
});

// Pass to SharedInfra capabilities:
const sharedInfra = {
  // ... other infra ...
  capabilities: [pgHandle],
};
```

### Use in a node

```ts
import { createFetchNode } from "@fuguejs/framework";
import { z } from "zod";

const UserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().email(),
});

const fetchUser = createFetchNode({
  id: "fetch-user",
  inputSchema: z.object({ userId: z.string() }),
  outputSchema: UserSchema,
  requires: ["db"] as const,
  fetch: async (input, ctx) => {
    // ctx.db is typed as PgCapability — non-null, schema-validated
    return ctx.db.queryOne(
      UserSchema,
      "SELECT id, name, email FROM users WHERE id = $1",
      [input.userId],
    );
  },
});
```

### Testing with the fake

```ts
import { createFakePgCapability } from "@fuguejs/pg";

const fakeDb = createFakePgCapability({
  "SELECT id, name, email FROM users WHERE id = $1": {
    rows: [{ id: "1", name: "Alice", email: "alice@example.com" }],
    params: ["1"],
  },
  "INSERT INTO orders (id) VALUES ($1)": { rowCount: 1 },
});

// Use in tests via makeNodeContext:
const ctx = makeNodeContext({
  runId: "test-run",
  dagId: "test-dag",
  capabilities: { db: fakeDb.client },
});
```

## API

### `PgCapability`

| Method | Description |
|--------|-------------|
| `query<T>(schema, sql, params?)` | Execute query, validate all rows against Zod schema |
| `queryOne<T>(schema, sql, params?)` | Execute query, validate first row (or null) |
| `execute(sql, params?)` | Execute write, return `{ rowCount }` |
| `queryRaw(sql, params?)` | Escape hatch: raw `unknown[]` rows, no validation — prefer `query` with a schema |
| `transaction(work)` | Run `work(tx)` in one pooled transaction (`BEGIN` / `COMMIT`, `ROLLBACK` on failure) |

All methods return `Result<T, FrameworkError>` — no exceptions escape.

### Transactions

```ts
const result = await ctx.db.transaction(async (tx) => {
  const inserted = await tx.execute("INSERT INTO calls (id) VALUES ($1)", [id]);
  if (!inserted.ok) return inserted;
  return tx.execute("INSERT INTO call_lines (call_id) VALUES ($1)", [id]);
});
```

`tx` exposes `query`, `queryOne`, `execute` and `queryRaw` on one pooled
connection. The transaction runs `BEGIN`, the callback, then `COMMIT` on `Ok`;
an `Err` or a thrown callback maps to an error after `ROLLBACK`. A connection
whose `COMMIT` failed is released as broken rather than returned to the pool. A
pool that does not expose `connect()` fails closed as a non-retriable
`pgCrash`.

A lost or refused connection is `transient`, so the framework may run the node
again. The statement may already have run, so make a write safe to repeat, for
example `INSERT … ON CONFLICT DO NOTHING` on the node's idempotency key.
Mapped errors never embed the SQL text: it may contain literals or credentials,
so only the driver message is kept.

### `createPgAdapter(config)`

Creates a `CapabilityHandle<"db">` with lifecycle management:
- `connect()`: validates connectivity with SELECT 1
- `close()`: drains the connection pool
- A connection lost while idle is logged and replaced on the next query
- `healthCheck()`: SELECT 1, racing a 5s timeout (a hung pool reports unhealthy)

Config options: `poolSize` (default 10), `statementTimeoutMs` (default 30000, applied as the pool's `statement_timeout`), `connectionTimeoutMs` (default 5000), `idleTimeoutMs` (default 10000), and `lazy` (alias `connectOnBoot: false`, omitting the boot probe). The host's `POSTGRES_URL` capability is built lazy: a database that is unreachable at boot no longer refuses the host.

### `createFakePgCapability(routes)`

In-memory fake for testing. A route matches its exact SQL and, when it names `params`, its exact bindings.
