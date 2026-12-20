/**
 * The one `documents` capability wiring shared by `main.ts` and `worker-main.ts`,
 * so adapter selection cannot drift between topologies (ADR-0052).
 *
 *   DOCUMENTS_ADAPTER unset     → undefined: not registered, and a DAG requiring
 *                                 `documents` fails the boot-time capability check
 *   DOCUMENTS_ADAPTER=fs        → @fuguejs/fs rooted at DOCUMENTS_FS_ROOT
 *   DOCUMENTS_ADAPTER=ms-graph  → @fuguejs/ms-graph over app-only client
 *                                 credentials (ms-graph-token.ts). MSGRAPH_BASE_URL
 *                                 (sovereign cloud) also derives the token scope
 *                                 when MSGRAPH_SCOPE is unset. MSGRAPH_RESOLVE_PATHS
 *                                 opts into `createPathResolvingMsGraphAdapter`
 *                                 (peterstorm/fugue#36) for tenants whose Graph
 *                                 backend rejects the item-path URL forms.
 *
 * The client secret is never logged (FR-041/SC-008).
 */

import type { CapabilityHandle } from "@fuguejs/framework";
import type { MsGraphAdapterConfig } from "@fuguejs/ms-graph";
import type { HostConfig } from "../domain/config.js";
import {
  createMsGraphTokenProvider as createDefaultMsGraphTokenProvider,
  type MsGraphTokenProviderConfig,
} from "./ms-graph-token.js";

interface MsGraphAdapterFactories {
  readonly createMsGraphAdapter: (
    config: MsGraphAdapterConfig,
  ) => CapabilityHandle<"documents">;
  readonly createPathResolvingMsGraphAdapter: (
    config: MsGraphAdapterConfig,
  ) => CapabilityHandle<"documents">;
}

export interface DocumentsCapabilitySeams {
  readonly createTokenProvider: (
    config: MsGraphTokenProviderConfig,
  ) => () => Promise<string>;
  readonly loadMsGraphAdapters: () => Promise<MsGraphAdapterFactories>;
}

const defaultDocumentsCapabilitySeams: DocumentsCapabilitySeams = {
  createTokenProvider: createDefaultMsGraphTokenProvider,
  loadMsGraphAdapters: async () => import("@fuguejs/ms-graph"),
};

export const buildDocumentsCapability = async (
  config: HostConfig,
  seams: DocumentsCapabilitySeams = defaultDocumentsCapabilitySeams,
): Promise<CapabilityHandle<"documents"> | undefined> => {
  if (config.DOCUMENTS_ADAPTER === "fs") {
    const { createFsAdapter } = await import("@fuguejs/fs");
    // Config validation (superRefine) guarantees DOCUMENTS_FS_ROOT is set.
    return createFsAdapter({ rootDir: config.DOCUMENTS_FS_ROOT! });
  }

  if (config.DOCUMENTS_ADAPTER === "ms-graph") {
    // Config validation (superRefine) guarantees the three MSGRAPH_* credentials.
    const graphBaseUrl = config.MSGRAPH_BASE_URL;
    const getAccessToken = seams.createTokenProvider({
      tenantId: config.MSGRAPH_TENANT_ID!,
      clientId: config.MSGRAPH_CLIENT_ID!,
      clientSecret: config.MSGRAPH_CLIENT_SECRET!,
      ...(config.MSGRAPH_TOKEN_URL !== undefined ? { tokenUrl: config.MSGRAPH_TOKEN_URL } : {}),
      // Sovereign cloud: the scope must match the Graph base's origin. With
      // neither override set, the provider's global-cloud default applies.
      scope:
        config.MSGRAPH_SCOPE ?? (graphBaseUrl !== undefined ? `${new URL(graphBaseUrl).origin}/.default` : undefined),
      ...(config.MSGRAPH_REQUEST_TIMEOUT_MS !== undefined
        ? { requestTimeoutMs: config.MSGRAPH_REQUEST_TIMEOUT_MS }
        : {}),
    });

    const adapterConfig: MsGraphAdapterConfig = {
      getAccessToken,
      ...(graphBaseUrl !== undefined ? { graphBaseUrl } : {}),
      ...(config.MSGRAPH_REQUEST_TIMEOUT_MS !== undefined
        ? { requestTimeoutMs: config.MSGRAPH_REQUEST_TIMEOUT_MS }
        : {}),
    };

    // Loaded only when configured.
    const { createMsGraphAdapter, createPathResolvingMsGraphAdapter } =
      await seams.loadMsGraphAdapters();
    return config.MSGRAPH_RESOLVE_PATHS
      ? createPathResolvingMsGraphAdapter(adapterConfig)
      : createMsGraphAdapter(adapterConfig);
  }

  return undefined;
};

/** The boot log line for the wired `documents` capability: non-secret config only (FR-041/SC-008). */
export const describeDocumentsAdapter = (config: HostConfig): string => {
  if (config.DOCUMENTS_ADAPTER === "fs") {
    return `@fuguejs/fs rooted at ${config.DOCUMENTS_FS_ROOT}`;
  }
  if (config.DOCUMENTS_ADAPTER === "ms-graph") {
    const parts: string[] = [];
    if (config.MSGRAPH_BASE_URL !== undefined) parts.push(`base ${config.MSGRAPH_BASE_URL}`);
    if (config.MSGRAPH_RESOLVE_PATHS) parts.push("path-resolving");
    const extra = parts.length > 0 ? ` ${parts.join(", ")}` : "";
    return `@fuguejs/ms-graph app-only (tenant ${config.MSGRAPH_TENANT_ID}${extra})`;
  }
  return "(unconfigured)";
};
