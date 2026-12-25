/** The CT-3 catalog and DAGs: real framework nodes calling their narrowed handles, and the record of what each node saw. */

import { z } from "zod";
import {
  createFetchNode,
  createTransformNode,
  DAG_INPUT,
  defineDag,
  err,
  nodeId as makeNodeId,
  ok,
  withHumanReview,
} from "@fuguejs/framework";
import type { FrameworkError, Result } from "@fuguejs/framework";
import type { RegisteredDag } from "../../../domain/registry.js";
import { isRecord } from "./parse.js";
import { declaredCapabilities, MAIL_SEND, registeredDagOf, SITES_READ, TEAM_A } from "./acceptance-world.js";
import { MAIL, sha, SITE_ID } from "./hitl-fixtures.js";

/** The per-testcase levers on the capability nodes: a hook set for a node runs before it calls its handles. */
export type NodeHooks = { readonly set: (nodeId: string, hook: NodeHook) => void };

/** A per-world lever on one node, acting on a fake edge; a returned error fails the node. */
export type NodeHook = () => Promise<FrameworkError | void>;

/** The append-only recorder the capability nodes write through: nothing it records can be reset or reordered. */
export type NodeRecorder = {
  readonly ran: (nodeId: string) => void;
  /** The handles a node was handed (each handle, then its members) and the rest of its context. */
  readonly handed: (handles: readonly unknown[], origin: unknown) => void;
  readonly handleFailed: (failure: unknown) => void;
  readonly hookOf: (nodeId: string) => NodeHook | undefined;
};

/**
 * What the capability nodes saw, for the FR-022 scan (surfacesOf): every
 * handle a node was handed, the rest of every node context (the run's
 * authority as the node sees it), and every failure a handle answered. Every
 * view is read-only and the nodes append through `recorder`, so no testcase
 * can reset or reorder what the scan reads.
 */
export type NodeObservation = {
  readonly nodeRuns: ReadonlyMap<string, number>;
  readonly hooks: NodeHooks;
  readonly handles: readonly unknown[];
  readonly origins: readonly unknown[];
  readonly handleFailures: readonly unknown[];
  readonly recorder: NodeRecorder;
};

export const createNodeObservation = (): NodeObservation => {
  const nodeRuns = new Map<string, number>();
  const hooks = new Map<string, NodeHook>();
  const handles: unknown[] = [];
  const origins: unknown[] = [];
  const handleFailures: unknown[] = [];
  return {
    nodeRuns,
    hooks: {
      set: (nodeId, hook) => {
        hooks.set(nodeId, hook);
      },
    },
    handles,
    origins,
    handleFailures,
    recorder: {
      ran: (nodeId) => {
        nodeRuns.set(nodeId, (nodeRuns.get(nodeId) ?? 0) + 1);
      },
      handed: (handed, origin) => {
        handles.push(...handed);
        origins.push(origin);
      },
      handleFailed: (failure) => {
        handleFailures.push(failure);
      },
      hookOf: (nodeId) => hooks.get(nodeId),
    },
  };
};

/** The node context's own values besides the handles of `requires`, as the node was handed them. */
const contextBesides = (ctx: unknown, requires: readonly string[]): Readonly<Record<string, unknown>> =>
  isRecord(ctx) ? Object.fromEntries(Object.entries(ctx).filter(([key, value]) => !requires.includes(key) && typeof value !== "function")) : {};

/** The handle a node reads for `capability` off its context, or undefined when it was handed none. */
const handleOf = (ctx: unknown, capability: string): unknown => (isRecord(ctx) ? ctx[capability] : undefined);

/** The node calls each required capability's narrowed handle: sendMail for mail.send, readSite for sites.read. */
const callHandle = async (ctx: unknown, capability: string, nodeId: string): Promise<Result<unknown, FrameworkError>> => {
  const handle = handleOf(ctx, capability);
  if (capability === MAIL_SEND && isRecord(handle) && typeof handle.sendMail === "function") {
    const sendMail = handle.sendMail as (m: typeof MAIL) => Promise<Result<unknown, FrameworkError>>;
    return sendMail(MAIL);
  }
  if (capability === SITES_READ && isRecord(handle) && typeof handle.readSite === "function") {
    const readSite = handle.readSite as (id: string) => Promise<Result<unknown, FrameworkError>>;
    return readSite(SITE_ID);
  }
  return err({ kind: "validation", nodeId: makeNodeId(nodeId), message: `no ${capability} handle on the node context` });
};

/**
 * A fetch node declaring `requires` that counts its runs, runs its hook (if
 * any), then calls the narrowed handle of each capability in `calls` (every
 * requirement unless given): a requirement it declares but does not call is
 * acquired at dispatch and passed through unused.
 */
export const capabilityNode = (observe: NodeObservation, id: string, requires: readonly string[], calls: readonly string[] = requires) =>
  createFetchNode({
    id,
    inputSchema: z.unknown(),
    outputSchema: z.unknown(),
    requires: declaredCapabilities(requires),
    fetch: async (_input: unknown, ctx: unknown) => {
      const { recorder } = observe;
      recorder.ran(id);
      const handed = requires.flatMap((capability) => {
        const handle = handleOf(ctx, capability);
        return [handle, ...(isRecord(handle) ? Object.values(handle) : [])];
      });
      recorder.handed(handed, contextBesides(ctx, requires));
      const hooked = await recorder.hookOf(id)?.();
      if (hooked !== undefined) return err(hooked);
      for (const capability of calls) {
        const used = await callHandle(ctx, capability, id);
        if (!used.ok) {
          recorder.handleFailed(used.error);
          return used;
        }
      }
      return ok({ node: id });
    },
  });

const collectNode = (id: string) =>
  createTransformNode({ id, inputSchema: z.unknown(), outputSchema: z.unknown(), transform: (input: unknown) => ok({ collected: input }) });

/** A healthy team-a registration of `dag` under `id`, timing out after `timeout` ms. */
export const registeredDag = (id: string, dag: RegisteredDag["dag"], timeout: number): RegisteredDag =>
  registeredDagOf({ id, team: TEAM_A, dag, timeout, sha });

/** What each node of the gated wave DAG requires. */
type GatedWaveRequires = { readonly draft: readonly string[]; readonly send: readonly string[]; readonly read: readonly string[] };

/** HITL: `draft` (gated) → `send` and `read` (one wave) → `done`, each capability node requiring its capabilities. */
export const gatedWaveDag = (observe: NodeObservation, id: string, requires: GatedWaveRequires): RegisteredDag => {
  const draft = withHumanReview(capabilityNode(observe, "draft", requires.draft), { prompt: "Send the drafted follow-up?" });
  const send = capabilityNode(observe, "send", requires.send);
  const read = capabilityNode(observe, "read", requires.read);
  const done = collectNode("done");
  const dag = defineDag({
    id,
    nodes: { draft, send, read, done },
    edges: [
      { from: DAG_INPUT, to: "draft" },
      { from: "draft", to: "send" },
      { from: "draft", to: "read" },
      { from: "send", to: "done" },
      { from: "read", to: "done" },
    ],
    outputNodeId: "done",
  });
  return registeredDag(id, dag, 10_000);
};
