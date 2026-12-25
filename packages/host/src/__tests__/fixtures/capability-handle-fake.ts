import type { CapabilityHandle } from "@fuguejs/framework";

type HandleLifecycle = Pick<CapabilityHandle, "connect" | "close" | "healthCheck" | "dependsOn">;

/**
 * A handle for a capability name the registry does not know, over any client
 * (an explicit `client: undefined` stays undefined). Only its lifecycle is checked.
 */
export const fakeCapabilityHandle = (
  name: string,
  overrides: HandleLifecycle & { readonly client?: unknown } = {},
): CapabilityHandle => ({ name, client: { __name: name }, ...overrides }) as unknown as CapabilityHandle;
