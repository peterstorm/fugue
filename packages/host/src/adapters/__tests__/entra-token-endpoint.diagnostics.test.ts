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
import { redactSecret } from "../../domain/redacted-secret.js";
import type {
  EntraClientId,
  EntraTenantId,
  TokenEndpointTransport,
  VerifiedDelegationGrant,
} from "../../domain/run-authority-contract.js";
import type { LogPort } from "../../ports.js";
import {
  requestClientCredentials,
  requestOnBehalfOf,
  requestRefresh,
  type EntraClient,
  type EntraTokenEndpoint,
} from "../entra-token-endpoint.js";
import { collectLogs } from "./fixtures/log-capture.js";
import { GRAPH, REALM_ASSERTION } from "./fixtures/token-request.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

// The configuration parser that mints these brands is not this module's; the casts stand in for its validated output.
const TENANT = "0f1e2d3c-4b5a-4968-8776-655443322110" as EntraTenantId;
const AGENT_IDENTITY = "1a2b3c4d-0000-4000-8000-000000000002" as EntraClientId;

const CLIENT: EntraClient = { tenant: TENANT, clientId: AGENT_IDENTITY, assertion: { kind: "realm-assertion", assertion: REALM_ASSERTION } };

// admitDelegatedPresentation is the only builder of a VerifiedDelegationGrant; this module reads only its token.
const USER = { token: redactSecret("user-token-sentinel"), claims: {} } as unknown as VerifiedDelegationGrant;

const BODY_SENTINEL = "body-sentinel-4c1d";
const MESSAGE_SENTINEL = "message-sentinel-77e0";

const signal = (): AbortSignal => new AbortController().signal;

const answering = (answer: () => Promise<{ readonly status: number; readonly json: Record<string, unknown> }>): TokenEndpointTransport => ({
  post: answer,
});

const GRANTS = {
  client_credentials: (endpoint: EntraTokenEndpoint) =>
    requestClientCredentials(endpoint, { kind: "resource", client: CLIENT, resource: GRAPH }, signal()),
  "on-behalf-of": (endpoint: EntraTokenEndpoint) => requestOnBehalfOf(endpoint, CLIENT, USER, GRAPH, signal()),
  refresh: (endpoint: EntraTokenEndpoint) => requestRefresh(endpoint, CLIENT, redactSecret("refresh-sentinel"), GRAPH, signal()),
} as const;
const GRANT_NAMES = ["client_credentials", "on-behalf-of", "refresh"] as const;

const NETWORK = { kind: "unreachable", hop: "entra", cause: { kind: "network" } } as const;

const run = async (grant: (typeof GRANT_NAMES)[number], http: TokenEndpointTransport) => {
  const { logger, logs } = collectLogs();
  const result = await GRANTS[grant]({ http, logger });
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
      expect(await GRANTS[grant]({ http: unreadable, logger: throwing })).toEqual({ ok: false, error: NETWORK });
      expect(await GRANTS[grant]({ http: failing, logger: throwing })).toEqual({ ok: false, error: NETWORK });
    });
  }
});
