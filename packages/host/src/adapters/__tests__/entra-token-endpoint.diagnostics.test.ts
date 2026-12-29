/**
 * The Entra token-endpoint diagnostics. Two failures the classifier cannot tell
 * from an outage, each logged before it is handed over as `network`:
 *
 * - a 2xx whose access_token or expires_in cannot be read (an Entra contract
 *   change): a warning naming the grant and the status;
 * - a transport failure that is no deadline (a transport defect): a warning
 *   naming the grant and the thrown value's name.
 *
 * And a refresh Entra refuses with AADSTS codes, which its fault does not carry:
 * a warning naming the status and the codes.
 *
 * No line carries body or message text (FR-022). Every other outcome
 * (a credential, any other status failure, a timeout, offline_access not granted)
 * logs nothing, and a throwing log never makes a grant reject.
 */

import { describe, expect, test } from "bun:test";
import type { TokenEndpointTransport } from "../../domain/run-authority-contract.js";
import type { LogPort } from "../../ports.js";
import { GRANT_NAMES, GRANTS, type GrantName } from "./fixtures/entra-grants.js";
import { collectLogs } from "./fixtures/log-capture.js";
import { liveSignal } from "./fixtures/scripted-transport.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

// The three grants, their client and the user's grant come from fixtures/entra-grants.ts.

const BODY_SENTINEL = "body-sentinel-4c1d";
const MESSAGE_SENTINEL = "message-sentinel-77e0";

const answering = (answer: () => Promise<{ readonly status: number; readonly json: Record<string, unknown> }>): TokenEndpointTransport => ({
  post: answer,
});

const NETWORK = { kind: "unreachable", hop: "entra", cause: { kind: "network" } } as const;

const run = async (grant: GrantName, http: TokenEndpointTransport) => {
  const { logger, logs } = collectLogs();
  const result = await GRANTS[grant]({ http, logger }, liveSignal());
  return { result, logs };
};

// ── The two logged failures ──────────────────────────────────────────────────

describe("a 2xx with no readable credential is logged, then handed over as network", () => {
  for (const grant of GRANT_NAMES) {
    test(`${grant}: a 2xx without expires_in warns with the grant and status, no body text`, async () => {
      const { result, logs } = await run(
        grant,
        answering(async () => ({ status: 200, json: { access_token: BODY_SENTINEL, refresh_token: BODY_SENTINEL } })),
      );
      expect(result).toEqual({ ok: false, error: NETWORK });
      expect(logs).toEqual([{ level: "warn", msg: "entra-token-answer-unreadable", data: { grant, status: 200 } }]);
      expect(JSON.stringify(logs)).not.toContain(BODY_SENTINEL);
    });
  }
});

describe("a non-deadline transport failure is logged by name, then handed over as network", () => {
  for (const grant of GRANT_NAMES) {
    test(`${grant}: a rejected TypeError warns with the grant and the error's name, never its message`, async () => {
      const { result, logs } = await run(grant, answering(() => Promise.reject(new TypeError(`fetch failed: ${MESSAGE_SENTINEL}`))));
      expect(result).toEqual({ ok: false, error: NETWORK });
      expect(logs).toEqual([{ level: "warn", msg: "entra-token-transport-failed", data: { grant, cause: "TypeError" } }]);
      expect(JSON.stringify(logs)).not.toContain(MESSAGE_SENTINEL);
    });

    test(`${grant}: a post that throws synchronously is logged the same way`, async () => {
      const http: TokenEndpointTransport = {
        post: () => {
          throw new RangeError(MESSAGE_SENTINEL);
        },
      };
      const { result, logs } = await run(grant, http);
      expect(result).toEqual({ ok: false, error: NETWORK });
      expect(logs).toEqual([{ level: "warn", msg: "entra-token-transport-failed", data: { grant, cause: "RangeError" } }]);
    });

    test(`${grant}: an answer whose status throws is read inside the request, so it is logged the same way, never a rejection`, async () => {
      const unreadable = {
        get status(): number {
          throw new SyntaxError(MESSAGE_SENTINEL);
        },
        json: {},
      };
      const { result, logs } = await run(grant, answering(async () => unreadable));
      expect(result).toEqual({ ok: false, error: NETWORK });
      expect(logs).toEqual([{ level: "warn", msg: "entra-token-transport-failed", data: { grant, cause: "SyntaxError" } }]);
      expect(JSON.stringify(logs)).not.toContain(MESSAGE_SENTINEL);
    });
  }
});

describe("a refused refresh is logged with the AADSTS codes its fault does not carry", () => {
  const refusing = (error: string, error_codes: readonly unknown[]) =>
    answering(async () => ({ status: 400, json: { error, error_codes, error_description: BODY_SENTINEL } }));

  for (const [why, error, code] of [
    ["the agent's Entra identity changed (ADR-0133)", "invalid_client", 7000110],
    ["the user's account is disabled", "invalid_grant", 50057],
  ] as const) {
    test(`${why}: warns with the status and code ${code}, no body text`, async () => {
      const { result, logs } = await run("refresh", refusing(error, [code]));
      expect(result).toEqual({ ok: false, error: { kind: "reauthorization-required", reason: "refused" } });
      expect(logs).toEqual([{ level: "warn", msg: "entra-refresh-refused", data: { status: 400, aadsts: [code] } }]);
      expect(JSON.stringify(logs)).not.toContain(BODY_SENTINEL);
    });
  }

  test("an entry that is no AADSTS code is left out", async () => {
    const { logs } = await run("refresh", refusing("invalid_grant", [BODY_SENTINEL, -1, 1.5, 50057]));
    expect(logs).toEqual([{ level: "warn", msg: "entra-refresh-refused", data: { status: 400, aadsts: [50057] } }]);
  });

  test("a refresh fault that names its own cause is not logged here: a federation mismatch, a missing consent, an outage", async () => {
    const mismatch = await run("refresh", refusing("invalid_client", [700213]));
    const consent = await run("refresh", refusing("invalid_grant", [65001]));
    const outage = await run("refresh", answering(async () => ({ status: 503, json: { error_codes: [50057] } })));
    expect([...mismatch.logs, ...consent.logs, ...outage.logs]).toEqual([]);
  });

  for (const grant of ["client_credentials", "on-behalf-of"] as const) {
    test(`${grant}: the same answer logs nothing, since no stored credential was refused`, async () => {
      const { logs } = await run(grant, refusing("invalid_grant", [50057]));
      expect(logs).toEqual([]);
    });
  }
});

// ── Everything else is silent ────────────────────────────────────────────────

describe("every other outcome logs nothing", () => {
  for (const grant of GRANT_NAMES) {
    test(`${grant}: a credential, a status failure and a timeout are silent`, async () => {
      const issued = await run(
        grant,
        answering(async () => ({ status: 200, json: { access_token: "a", expires_in: 60, refresh_token: "r" } })),
      );
      expect(issued.result.ok).toBe(true);
      const refused = await run(grant, answering(async () => ({ status: 400, json: { error: "invalid_grant" } })));
      expect(refused.result.ok).toBe(false);
      const timedOut = await run(grant, answering(() => Promise.reject(new DOMException("t", "TimeoutError"))));
      expect(timedOut.result).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "timeout" } } });
      expect([...issued.logs, ...refused.logs, ...timedOut.logs]).toEqual([]);
    });
  }

  test("on-behalf-of: a 2xx without refresh_token is offline_access not granted, not an unreadable answer", async () => {
    const { result, logs } = await run("on-behalf-of", answering(async () => ({ status: 200, json: { access_token: "a", expires_in: 60 } })));
    expect(result).toEqual({ ok: false, error: { kind: "unconfigured", why: "rejected", keys: ["offline_access"] } });
    expect(logs).toEqual([]);
  });
});

describe("a log that throws never makes a grant reject", () => {
  const throwing: LogPort = {
    info: () => {
      throw new Error("log down");
    },
    warn: () => {
      throw new Error("log down");
    },
    error: () => {
      throw new Error("log down");
    },
  };

  for (const grant of GRANT_NAMES) {
    test(`${grant}: both outage diagnostics fall back and the grant still answers network`, async () => {
      const unreadable = answering(async () => ({ status: 200, json: {} }));
      const failing = answering(() => Promise.reject(new TypeError("boom")));
      expect(await GRANTS[grant]({ http: unreadable, logger: throwing }, liveSignal())).toEqual({ ok: false, error: NETWORK });
      expect(await GRANTS[grant]({ http: failing, logger: throwing }, liveSignal())).toEqual({ ok: false, error: NETWORK });
    });
  }

  test("refresh: the refusal's diagnostic falls back and the answer is still re-authorization", async () => {
    const http = answering(async () => ({ status: 400, json: { error: "invalid_grant", error_codes: [50057] } }));
    const error = { kind: "reauthorization-required", reason: "refused" } as const;
    expect(await GRANTS.refresh({ http, logger: throwing }, liveSignal())).toEqual({ ok: false, error });
  });
});
