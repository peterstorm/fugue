/**
 * A booted host whose log refuses audit records (ADR-0129): what they record
 * still gets its answer, and `/health` counts each one, whether human review or
 * the capability broker wrote it.
 */

import { afterEach, expect, it } from "bun:test";
import { createInMemoryBackend } from "@fuguejs/framework";
import type { LogPort } from "../ports.js";
import {
  bootHarness, getAsAdmin, hostOf, MAIL_AGENT, MAIL_DAG, MAIL_ENTRA, MAIL_INPUT, mailDagLoader, postAsAdmin, REALM_ISSUER,
} from "./fixtures/boot-harness.js";

const harness = bootHarness("fugue-lost-audit");
afterEach(harness.teardown);

/** Refuses the two audit records this test causes, and takes every other line. */
const auditRefusingLogger = (): LogPort => {
  const log = (message: string): void => {
    if (message === "hitl-decision" || message === "capability broker refused authority") throw new Error("disk full");
  };
  return { info: log, warn: log, error: log };
};

it("answers as before, and /health is degraded by one per record lost, from the first", async () => {
  const booted = await harness.boot({
    // A brokered host that grants nothing: its one DAG's scope is refused, and audited, without a network call.
    env: {
      TEAMS_WEBHOOK_URL: "https://teams.example.test/hook",
      REALM_JWT_ISSUER: REALM_ISSUER,
      AGENT_CLIENT_MAP: JSON.stringify({ [MAIL_DAG]: MAIL_AGENT }),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({ [MAIL_AGENT]: { clientId: MAIL_AGENT, clientSecret: "never-sent" } }),
      ENTRA_TENANT_ID: "0f8fad5b-d9cb-469f-a165-70867728950e",
      ENTRA_IDENTITY_MODEL: "app-registration",
      ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL_AGENT]: MAIL_ENTRA }),
    },
    loader: mailDagLoader().loader,
    queueBackend: createInMemoryBackend(),
    auditLogger: auditRefusingLogger(),
  });
  hostOf(booted);
  const health = async (): Promise<unknown> => (await getAsAdmin(booted, "/health")).json();
  expect(await health()).toMatchObject({ status: "ok", failedAuditWrites: 0 });

  expect((await postAsAdmin(booted, "/runs/no-such-run/approve", { decision: "approve" })).status).toBe(404);
  expect(await health()).toMatchObject({ status: "degraded", failedAuditWrites: 1 });

  expect((await postAsAdmin(booted, `/dags/${MAIL_DAG}/run`, MAIL_INPUT)).status).toBe(403);
  expect(await health()).toMatchObject({ status: "degraded", failedAuditWrites: 2 });
});
