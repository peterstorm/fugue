/**
 * The two Entra token-endpoint failures the classifier cannot tell from an
 * outage, each logged before it is handed over as `network`:
 *
 * - a 2xx whose access_token or expires_in cannot be read (an Entra contract
 *   change): a warning naming the grant and the status;
 * - a transport failure that is no deadline (a transport defect): a warning
 *   naming the grant and the thrown value's name.
 *
 * Neither line carries body or message text (FR-022). Every other outcome
 * (a credential, a status failure, a timeout, offline_access not granted)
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
    test(`${grant}: both diagnostics fall back and the grant still answers network`, async () => {
      const unreadable = answering(async () => ({ status: 200, json: {} }));
      const failing = answering(() => Promise.reject(new TypeError("boom")));
      expect(await GRANTS[grant]({ http: unreadable, logger: throwing }, liveSignal())).toEqual({ ok: false, error: NETWORK });
      expect(await GRANTS[grant]({ http: failing, logger: throwing }, liveSignal())).toEqual({ ok: false, error: NETWORK });
    });
  }
});
