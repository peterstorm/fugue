/**
 * UDS reverse proxy: forwards a request to the resolved tenant's worker socket
 * with a signed `X-Fugue-Tenant` header and returns the worker's response verbatim.
 *
 * Security (multi-tenant spec FR-005, FR-007, AD-8): the only credential here is
 * the platform-internal `FUGUE_SUPERVISOR_HMAC_KEY`, not a tenant secret. The
 * 0600 socket is the primary isolation; the header (`<tenantId>.<hmac>`, defined
 * in `domain/tenant-header.ts`) is the worker's secondary check. Any client-sent
 * tenant header is stripped and replaced (OWASP API1/API8). `Authorization` is
 * forwarded unchanged so the worker re-validates the bearer.
 *
 * Fail-closed (multi-tenant spec FR-041, AD-8): a transport failure is
 * `worker-unavailable` (503) for this tenant only.
 */

import type { Result } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import type { Tenant, TenantId } from "../domain/tenant.js";
import type { HostError } from "../domain/host-error.js";
import { workerUnavailable } from "../domain/host-error.js";
// The worker's `verifyTenantHeader` uses the same module; do not re-implement here.
import { deriveWorkerHmacKey, signTenantHeader, TENANT_HEADER_NAME } from "../domain/tenant-header.js";

/**
 * Sign iff a key is configured; shared by the data path and the probe so they
 * cannot drift. `hmacKey` is the supervisor's key: the header is signed with the
 * worker's own key derived from it (`deriveWorkerHmacKey`), the only key that
 * worker holds (#229). Without a key the worker skips verification. Mutates `headers`.
 */
const applySignedTenantHeader = (headers: Headers, hmacKey: string | undefined, tenant: TenantId): Headers => {
  if (hmacKey !== undefined) {
    headers.set(TENANT_HEADER_NAME, signTenantHeader(deriveWorkerHmacKey(hmacKey, tenant), tenant));
  }
  return headers;
};

export type UdsTransport = (
  socketPath: string,
  request: Request,
) => Promise<Result<Response, { readonly reason: string }>>;

/**
 * Added to `MAX_DAG_TIMEOUT_MS` to derive the data-path proxy deadline; derived,
 * not configured, so the two bounds cannot disagree.
 */
export const UDS_PROXY_OVERHEAD_MS = 15_000;

/** A healthy worker answers `/health` immediately; slower is as good as dead for routing. */
export const PROBE_UDS_TIMEOUT_MS = 5_000;

/**
 * Bun's `fetch(url, { unix })`; the URL host is a sentinel.
 *
 * Bounded wait: a worker that accepts the connection and then stalls never
 * settles the fetch. `supervisor.ts` releases the admission slot only after this
 * await, so an unbounded wait would leak slots until the tenant is permanently
 * `tenant-over-quota`. The deadline turns that silent lockout into a visible 503.
 */
export const makeBunUdsTransport = (timeoutMs: number): UdsTransport =>
  async (socketPath, request) => {
    try {
      const url = new URL(request.url);
      const target = `http://uds.fugue.internal${url.pathname}${url.search}`;
      const res = await fetch(target, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: AbortSignal.timeout(timeoutMs),
        // Required for a streamed body under the fetch contract.
        ...(request.body !== null ? { duplex: "half" } : {}),
        // Bun-specific: dial the Unix-domain socket instead of a TCP host.
        unix: socketPath,
      } as RequestInit & { unix: string; duplex?: "half" });
      return ok(res);
    } catch (e) {
      // Name a stall distinctly from a connect failure so the 503 is diagnosable.
      const timedOut = e instanceof DOMException && e.name === "TimeoutError";
      return err({
        reason: timedOut
          ? `worker did not respond within ${timeoutMs}ms (stalled — request aborted)`
          : e instanceof Error ? e.message : String(e),
      });
    }
  };

/**
 * Two traps the worker enforces: the route is `/health` (not `/healthz`; a 404
 * reads every live worker as dead → SIGKILL → 503), and with an HMAC key the
 * worker verifies the tenant header on every request including `/health`, so an
 * unsigned probe gets 401.
 */
export const buildProbeRequest = (hmacKey: string | undefined, tenant: TenantId): Request => {
  const headers = applySignedTenantHeader(new Headers(), hmacKey, tenant);
  return new Request("http://uds.fugue.internal/health", { method: "GET", headers });
};

interface UdsProxyDeps {
  /**
   * `FUGUE_SUPERVISOR_HMAC_KEY`, not a tenant secret. When undefined, isolation
   * rests on the 0600 socket alone and no header is sent; the client's header is
   * still stripped.
   */
  readonly hmacKey: string | undefined;
  readonly transport: UdsTransport;
  readonly logger?: import("../ports.js").LogPort;
}

/**
 * The client's `X-Fugue-Tenant` is always deleted before the supervisor signs,
 * so a client cannot smuggle a tenant principal even when the key is unset.
 */
export const buildForwardRequest = (
  inbound: Request,
  tenant: Tenant,
  hmacKey: string | undefined,
): Request => {
  const headers = new Headers(inbound.headers);
  // `Headers.delete` is case-insensitive, so every casing is stripped.
  headers.delete(TENANT_HEADER_NAME);
  applySignedTenantHeader(headers, hmacKey, tenant.id);
  const hasBody = inbound.method !== "GET" && inbound.method !== "HEAD";
  return new Request(inbound.url, {
    method: inbound.method,
    headers,
    ...(hasBody ? { body: inbound.body, duplex: "half" } : {}),
  } as RequestInit & { duplex?: "half" });
};

/** The worker's `Response` is returned unchanged; a transport failure is this tenant's 503. */
export const proxyToWorker = async (
  deps: UdsProxyDeps,
  inbound: Request,
  tenant: Tenant,
  socketPath: string,
): Promise<Result<Response, HostError>> => {
  const forward = buildForwardRequest(inbound, tenant, deps.hmacKey);
  const res = await deps.transport(socketPath, forward);
  if (!res.ok) {
    deps.logger?.warn("[supervisor] UDS proxy transport failed — worker unavailable", {
      // Names only the caller's own tenant (multi-tenant spec FR-041).
      tenant: tenant.id,
      reason: res.error.reason,
    });
    return err(workerUnavailable(tenant.id));
  }
  return ok(res.value);
};
