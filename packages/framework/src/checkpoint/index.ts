export {
  type Checkpointer,
  type CheckpointerLoadOpts,
  type CorruptCheckpointAddress,
  type RunMeta,
  type NodeState,
  type NodeStateRecord,
  type RunState,
  type SaveNodeOpts,
  type InMemoryStoredMeta,
  corruptCheckpointAddressValue,
  InMemoryCheckpointer,
  // The shared decision/grammar surface, exported so out-of-package backends
  // (the host's Redis adapter) make the same decisions by calling the same
  // functions instead of re-encoding them:
  //   evaluateCheckpointLoadGates — gate ORDER and verdict construction
  //   parseRunMetaRecord / parseNodeStateRecord — the persisted record grammar
  //   parseCanonicalIsoDate — the timestamp grammar those two are built on
  //   snapshotExpectedDagFingerprint — the hostile load-options seam
  //   standardCheckpointClockRead — the injected-clock guard
  //   encodeStoredNodeKey — the composite address, failing WITHOUT a write
  //   reportCorruptCheckpointEntry — the drop-and-surface observability policy
  //   TTL_SECONDS — the FR-027 expiry contract
  type CorruptCheckpointReportInput,
  TTL_SECONDS,
  encodeStoredNodeKey,
  evaluateCheckpointLoadGates,
  parseCanonicalIsoDate,
  parseNodeStateRecord,
  parseRunMetaRecord,
  reportCorruptCheckpointEntry,
  snapshotExpectedDagFingerprint,
  standardCheckpointClockRead,
} from "./checkpointer.js";
// Also re-exported for its side effect: the CapabilityRegistry augmentation.
export { CHECKPOINTER_CAPABILITY } from "./capability.js";
export { dagFingerprint, FRAMEWORK_VERSION } from "./fingerprint.js";
export { resumeContractHash } from "./behaviour-manifest.js";
export {
  compositeNodeKey,
  parseCompositeNodeKey,
  DEFAULT_NODE_NAMESPACE,
  type CompositeNodeKeyOpts,
  type ParsedCompositeNodeKey,
} from "../shared/composite-node-key.js";
// RedisCheckpointer and RedisFreshnessIndex are exported from
// `@fuguejs/framework/redis` — importing them here would pull ioredis into
// every consumer's bundle.
