// Session policy and row caps on @fuguejs/oracle (#239): every pooled query is
// bounded and runs inside a read-only transaction with audit metadata.

import { describe, expect, it, mock } from "bun:test";
import { z } from "zod";
import { createOracleAdapter, createOracleClient } from "../index.js";
import type { OracleExecuteOptions, OracleQueryable } from "../index.js";

const Row = z.object({ id: z.number() });

describe("@fuguejs/oracle — client row caps and per-query options", () => {
  it("caps rows at the configured and per-query limit and forwards options", async () => {
    const seen: OracleExecuteOptions[] = [];
    const queryable: OracleQueryable = {
      execute: async (_sql, _binds, opts) => {
        seen.push(opts ?? {});
        return { rows: [{ id: 1 }, { id: 2 }, { id: 3 }] };
      },
    };
    const client = createOracleClient(queryable, { maxRows: 2, readOnlyTransaction: false });
    const capped = await client.query(Row, "SELECT id FROM t");
    expect(capped).toEqual({ ok: true, value: [{ id: 1 }, { id: 2 }] });
    const one = await client.queryRaw("SELECT id FROM t", {}, { maxRows: 1, action: "lookup" });
    expect(one).toEqual({ ok: true, value: [{ id: 1 }] });
    expect(seen[0]).toMatchObject({ maxRows: 2, readOnlyTransaction: false });
    expect(seen[1]).toMatchObject({ maxRows: 1, action: "lookup" });
  });
});

describe("@fuguejs/oracle — pooled session policy", () => {
  it("sets audit metadata, opens a read-only transaction, caps rows, and rolls back", async () => {
    const calls: Array<{ readonly sql: string; readonly opts?: Record<string, unknown> }> = [];
    let closed = 0;
    void mock.module("oracledb", () => {
      const mod = {
        OUT_FORMAT_OBJECT: 4002,
        createPool: async () => ({
          getConnection: async () => ({
            execute: async (sql: string, _binds?: unknown, opts?: Record<string, unknown>) => {
              calls.push({ sql, ...(opts === undefined ? {} : { opts }) });
              return sql.startsWith("SELECT") ? { rows: [{ id: 1 }, { id: 2 }, { id: 3 }] } : {};
            },
            close: async () => { closed += 1; },
          }),
          close: async () => {},
        }),
      };
      return { default: mod, ...mod };
    });

    const handle = createOracleAdapter({
      connectString: "dbhost:1521/SVC",
      user: "u",
      password: "p",
      clientIdentifier: "ref-1",
      module: "reclaw-diag",
      action: "lookup",
      maxRows: 2,
    });
    const result = await handle.client.query(Row, "SELECT id FROM t", {}, { clientIdentifier: "ref-2" });
    expect(result).toEqual({ ok: true, value: [{ id: 1 }, { id: 2 }] });
    expect(closed).toBe(1);
    expect(calls.map((c) => c.sql)).toEqual([
      "BEGIN DBMS_SESSION.SET_IDENTIFIER('ref-2'); END;",
      "ALTER SESSION SET MODULE = 'reclaw-diag' ACTION = 'lookup'",
      "SET TRANSACTION READ ONLY",
      "SELECT id FROM t",
      "ROLLBACK",
    ]);
    const select = calls.find((c) => c.sql === "SELECT id FROM t");
    expect(select?.opts).toMatchObject({ outFormat: 4002, maxRows: 2 });
    await handle.close?.();
  });

  it("can disable the read-only transaction per query", async () => {
    const calls: string[] = [];
    void mock.module("oracledb", () => {
      const mod = {
        OUT_FORMAT_OBJECT: 4002,
        createPool: async () => ({
          getConnection: async () => ({
            execute: async (sql: string) => {
              calls.push(sql);
              return sql.startsWith("SELECT") ? { rows: [{ id: 1 }] } : {};
            },
            close: async () => {},
          }),
          close: async () => {},
        }),
      };
      return { default: mod, ...mod };
    });
    const handle = createOracleAdapter({ connectString: "dbhost:1521/SVC", user: "u", password: "p", readOnlyTransaction: false });
    const result = await handle.client.queryRaw("SELECT id FROM t");
    expect(result).toEqual({ ok: true, value: [{ id: 1 }] });
    expect(calls).toEqual(["SELECT id FROM t"]);
    await handle.close?.();
  });
});
