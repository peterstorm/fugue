/** An in-process stand-in for the UDS transport into the worker app. */

import { err, ok } from "@fuguejs/framework";
import type { UdsTransport } from "../../../supervisor/uds-proxy.js";

export type WorkerFetch = (request: Request) => Response | Promise<Response>;

/** One request the supervisor forwarded, and the worker's answer, exactly as they crossed the socket. */
export type ForwardedExchange = {
  readonly socketPath: string;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: number;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly body: string;
};

export type InProcessUdsTransport = {
  readonly transport: UdsTransport;
  readonly exchanges: readonly ForwardedExchange[];
  /** While false, every connect fails as a refused socket (the worker is down). */
  readonly setReachable: (reachable: boolean) => void;
};

export const createInProcessUdsTransport = (worker: WorkerFetch): InProcessUdsTransport => {
  const exchanges: ForwardedExchange[] = [];
  let reachable = true;
  const transport: UdsTransport = async (socketPath, request) => {
    if (!reachable) return err({ reason: `connect ECONNREFUSED ${socketPath}` });
    const headers = Object.fromEntries(request.headers);
    const response = await worker(request);
    const body = await response.clone().text();
    exchanges.push({
      socketPath,
      method: request.method,
      path: new URL(request.url).pathname,
      headers,
      status: response.status,
      responseHeaders: Object.fromEntries(response.headers),
      body,
    });
    return ok(response);
  };
  return {
    transport,
    exchanges,
    setReachable: (next) => {
      reachable = next;
    },
  };
};
