// A node's incoming edge sources, computed by `computeIncomingByNode` at compile
// time. `DAG_INPUT` is admissible as the `NodeId` subtype `DagInputId`.

import type { NodeId } from "../types/ids.js";

export interface IncomingSources {
  readonly required: readonly NodeId[];
  readonly optional: readonly NodeId[];
}
