/**
 * The e2e DAGs' one way to reach a brokered handle's operation. The host merges
 * each minted handle into the node context under its capability name; its type
 * augmentation is internal to the host package, so a DAG parses the one
 * operation it calls instead of casting the whole context.
 */

import type { FrameworkError, Result } from "@fuguejs/framework";

// The brokered capabilities these DAGs declare. Their handles are typed
// `unknown` here on purpose: operationOf parses the one operation a node calls.
declare module "@fuguejs/framework" {
  interface CapabilityRegistry {
    readonly "msgraph:sites.read": unknown;
    readonly "msgraph:mail.send": unknown;
    readonly "dynamics:read": unknown;
  }
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null;

/** The named operation of the handle under `capability`, bound to its handle; undefined when the context carries none. */
export const operationOf = <A, O>(
  ctx: unknown,
  capability: string,
  operation: string,
): ((arg: A) => Promise<Result<O, FrameworkError>>) | undefined => {
  const handle = isRecord(ctx) ? ctx[capability] : undefined;
  const method = isRecord(handle) ? handle[operation] : undefined;
  return typeof method === "function" ? (arg: A) => Promise.resolve(method.call(handle, arg)) : undefined;
};
