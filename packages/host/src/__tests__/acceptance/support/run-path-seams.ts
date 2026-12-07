/**
 * The run path's five production seams (RunPathSeams), assembled in one place
 * for every acceptance file that builds the run-start world
 * (acceptance-world.ts): the CT-1 behaviour and budget files measure and judge
 * exactly the same path, and a change to the seam list is made here alone.
 *
 * The wiring module loads lazily, per world: a failure to load it fails the
 * testcase that builds the world, never collection.
 */

import { proxyToWorker } from "../../../supervisor/uds-proxy.js";
import { createAuthMiddleware } from "../../../http/middleware/auth.js";
import { createRunDagHandler } from "../../../http/handlers/run-dag.js";
import { errorResponse } from "../../../http/response.js";
import type { RunPathSeams } from "./acceptance-world.js";

export const loadRunPathSeams = async (): Promise<RunPathSeams> => {
  const { composeRunAuthorityWiring } = await import("../../../adapters/run-authority-wiring.js");
  return { proxyToWorker, createAuthMiddleware, createRunDagHandler, errorResponse, composeRunAuthorityWiring };
};
