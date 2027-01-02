/**
 * THE rendering of `run-authority-refused` on every HTTP surface
 * (http/run-authority-refused-response.ts): the refusal's status from CT-1's
 * table, its curated message, `details: {refusal}`, and IN-28's operator line
 * for a refusal at 500 or above.
 *
 * Three surfaces answer a refusal: POST /dags/:id/run (run-dag.ts, whose own
 * rows are in run-dag-authority.test.ts), POST /runs/:runId/delegation
 * (runs.ts) and the error-handler middleware. Each row below proves one of the
 * latter two leaves the same operator line run-dag does, so a 5xx refusal is
 * never answered without one.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { err, nodeId, ok, dagId as mkDagId, runId as mkRunId } from "@fuguejs/framework";
import type { RunId } from "@fuguejs/framework";
import type { HostEnv } from "../../http/env.js";
import { createReauthorizeRunHandler } from "../../http/handlers/runs.js";
import { createErrorHandler } from "../../http/middleware/error-handler.js";
import {
  RUN_AUTHORITY_REFUSED_AT_SERVER_STATUS,
  isServerStatusRefusal,
  runAuthorityRefusedResponse,
} from "../../http/run-authority-refused-response.js";
import { runAuthorityRefusalStatus } from "../../domain/run-authority-refusal.js";
import type { RunAuthorityRefusal } from "../../domain/run-authority-contract.js";
import { CA_CLAIMS } from "../../domain/__tests__/fixtures/claims-challenge.js";
import type { HitlRunService } from "../../hitl/service.js";
import type { LogPort } from "../../ports.js";

type LogLine = { readonly level: string; readonly msg: string; readonly data: Record<string, unknown> | undefined };

const recordingLogger = (): { readonly logger: LogPort; readonly lines: LogLine[] } => {
  const lines: LogLine[] = [];
  const at = (level: string) => (msg: string, data?: Record<string, unknown>): void => void lines.push({ level, msg, data });
  return { logger: { info: at("info"), warn: at("warn"), error: at("error") }, lines };
};

/** One refusal per status class the table assigns, each with the status it must answer. */
const REFUSALS: readonly { readonly refusal: RunAuthorityRefusal; readonly status: number }[] = [
  { refusal: { kind: "identity-binding-mismatch", field: "oid" }, status: 403 },
  { refusal: { kind: "delegation-not-established", reason: "refused" }, status: 403 },
  // Entra's claims challenge (ADR-0111) reaches the client in details.refusal, at the refused row's status.
  { refusal: { kind: "delegation-not-established", reason: "refused", claims: CA_CLAIMS }, status: 403 },
  { refusal: { kind: "delegation-not-established", reason: "defect" }, status: 500 },
  { refusal: { kind: "delegation-not-established", reason: "federation-rejected" }, status: 502 },
  { refusal: { kind: "delegation-not-established", reason: "unreachable" }, status: 503 },
  { refusal: { kind: "capability-unknown", capabilities: [{ nodeId: nodeId("read"), capability: "msgraph:files.write" }] }, status: 503 },
];

const RUN_ID: RunId = mkRunId("run-parked-1");

describe("isServerStatusRefusal: the one 500 threshold", () => {
  it("holds exactly for the refusals the table answers at 500 or above", () => {
    for (const { refusal, status } of REFUSALS) {
      const tabled: number = runAuthorityRefusalStatus(refusal);
      expect([refusal, tabled]).toEqual([refusal, status]);
      expect([refusal, isServerStatusRefusal(refusal)]).toEqual([refusal, status >= 500]);
    }
  });
});

describe("runAuthorityRefusedResponse", () => {
  const render = async (refusal: RunAuthorityRefusal, logger: LogPort) => {
    const app = new Hono();
    app.get("/", (c) => runAuthorityRefusedResponse(c, refusal, { dagId: mkDagId("files"), runId: RUN_ID }, logger));
    const res = await app.request("/");
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("answers the table's status with the refusal as details and the correlation ids, at every status", async () => {
    for (const { refusal, status } of REFUSALS) {
      const { body, ...answered } = await render(refusal, recordingLogger().logger);
      expect(answered.status).toBe(status);
      expect(body).toMatchObject({ ok: false, error: "run-authority-refused", details: { refusal }, dagId: "files", runId: RUN_ID });
      expect(body["message"]).toStartWith("run authority refused: ");
    }
  });

  it("IN-28: a refusal at 500 or above leaves one operator line naming its kind, reason, status and ids; below 500 none", async () => {
    for (const { refusal, status } of REFUSALS) {
      const { logger, lines } = recordingLogger();
      await render(refusal, logger);
      if (status < 500) {
        expect([refusal, lines]).toEqual([refusal, []]);
        continue;
      }
      expect(lines).toEqual([
        {
          level: "error",
          msg: RUN_AUTHORITY_REFUSED_AT_SERVER_STATUS,
          data: {
            kind: "run-authority-refused",
            refusal: refusal.kind,
            ...(refusal.kind === "delegation-not-established" ? { reason: refusal.reason } : {}),
            status,
            dagId: "files",
            runId: RUN_ID,
          },
        },
      ]);
    }
  });
});

describe("POST /runs/:runId/delegation answers a refusal through the shared renderer", () => {
  /** A run service whose only live method refuses every presentation with `refusal`. */
  const refusingHitl = (refusal: RunAuthorityRefusal): HitlRunService => {
    const unreached = async (): Promise<never> => {
      throw new Error("not reached by these rows");
    };
    return {
      startRun: unreached,
      processRun: unreached,
      recordApproval: unreached,
      cancelRun: unreached,
      reauthorizeRun: async () => err({ kind: "run-authority-refused", refusal }),
      reconcileActiveRuns: unreached,
      getRun: unreached,
      readReview: unreached,
      listOpenReviews: unreached,
    };
  };

  /** The delegation route alone, behind an admin caller, over `hitl`. */
  const delegationApp = (hitl: HitlRunService, logger: LogPort): Hono<HostEnv> => {
    const app = new Hono<HostEnv>();
    app.use("*", async (c, next) => {
      c.set("authIdentity", { kind: "admin" });
      await next();
    });
    app.post("/runs/:runId/delegation", createReauthorizeRunHandler({ hitl, logger }));
    return app;
  };

  const present = async (refusal: RunAuthorityRefusal, logger: LogPort) => {
    const res = await delegationApp(refusingHitl(refusal), logger).request(`/runs/${RUN_ID}/delegation`, { method: "POST" });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("IN-28: a 5xx refusal (an unreachable or rejected federation leg) leaves the operator line run-dag leaves; a 4xx none", async () => {
    for (const { refusal, status } of REFUSALS) {
      const { logger, lines } = recordingLogger();
      const answered = await present(refusal, logger);
      expect(answered.status).toBe(status);
      expect(answered.body).toMatchObject({ error: "run-authority-refused", details: { refusal }, runId: RUN_ID });
      const errors = lines.filter((l) => l.level === "error");
      if (status >= 500) {
        expect(errors.map((l) => [l.msg, l.data])).toEqual([
          [RUN_AUTHORITY_REFUSED_AT_SERVER_STATUS, expect.objectContaining({ kind: "run-authority-refused", refusal: refusal.kind, status, runId: RUN_ID })],
        ]);
      } else {
        expect([refusal, errors]).toEqual([refusal, []]);
      }
    }
  });

  it("an accepted presentation answers 202 and logs nothing", async () => {
    const { logger, lines } = recordingLogger();
    const hitl: HitlRunService = { ...refusingHitl({ kind: "identity-binding-mismatch", field: "oid" }), reauthorizeRun: async () => ok(undefined) };
    const res = await delegationApp(hitl, logger).request(`/runs/${RUN_ID}/delegation`, { method: "POST" });
    expect(res.status).toBe(202);
    expect(lines).toEqual([]);
  });
});

describe("the error-handler middleware answers a thrown refusal through the shared renderer", () => {
  it("IN-28: a thrown 5xx refusal keeps its message and details and leaves the operator line; a 4xx none", async () => {
    for (const { refusal, status } of REFUSALS) {
      const { logger, lines } = recordingLogger();
      const app = new Hono();
      app.onError(createErrorHandler(logger));
      app.get("/throw", () => {
        throw new Error("refused", { cause: { kind: "run-authority-refused", refusal } });
      });
      const res = await app.request("/throw");
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(status);
      expect(body).toMatchObject({ error: "run-authority-refused", details: { refusal } });
      const errors = lines.filter((l) => l.level === "error");
      if (status >= 500) {
        expect(errors.map((l) => [l.msg, l.data])).toEqual([
          [RUN_AUTHORITY_REFUSED_AT_SERVER_STATUS, expect.objectContaining({ kind: "run-authority-refused", refusal: refusal.kind, status })],
        ]);
      } else {
        expect([refusal, errors]).toEqual([refusal, []]);
      }
    }
  });
});
