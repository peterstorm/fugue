/** The run-owner lookup: a run id resolves to the active tenant holding its record key. */

import { describe, expect, it } from "bun:test";
import { err, ok } from "@fuguejs/framework";
import { createRunTenantPort } from "../../adapters/tenant-run-work.js";
import { markTenant } from "../../domain/tenant.js";
import { markTeam } from "../../domain/auth.js";
import { tid } from "../fixtures/tenant-id.js";

const acme = markTenant(tid("acme"), markTeam("acme-team"));
const beta = markTenant(tid("beta"), markTeam("beta-team"));

describe("createRunTenantPort", () => {
  it("reads each active tenant's run record key and returns the owner", async () => {
    const looked: string[] = [];
    const port = createRunTenantPort(
      {
        get: async (key) => {
          looked.push(key);
          return ok<string | null>(key === "fugue:beta:hitl:run:r1" ? "{}" : null);
        },
      },
      () => [acme, beta],
    );
    const r = await port.tenantOfRun("r1");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value?.id).toBe(beta.id);
    expect(looked).toEqual(["fugue:acme:hitl:run:r1", "fugue:beta:hitl:run:r1"]);
  });

  it("returns undefined for an absent run and never reads Redis for an invalid run id", async () => {
    let reads = 0;
    const port = createRunTenantPort(
      {
        get: async () => {
          reads += 1;
          return ok<string | null>(null);
        },
      },
      () => [acme],
    );
    const absent = await port.tenantOfRun("missing");
    expect(absent).toEqual({ ok: true, value: undefined });
    const invalid = await port.tenantOfRun("not a run id");
    expect(invalid).toEqual({ ok: true, value: undefined });
    expect(reads).toBe(1);
  });

  it("propagates a Redis failure as an Err", async () => {
    const port = createRunTenantPort(
      { get: async () => err({ kind: "redis-unavailable", operation: "GET run" }) },
      () => [acme],
    );
    const r = await port.tenantOfRun("r1");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("redis-unavailable");
  });
});
