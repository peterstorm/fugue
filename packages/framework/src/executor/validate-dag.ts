// Public re-export of the pure DagDef parser, which lives in shared/ so
// dag-runtime can reuse it without reversing the layer dependency.
export {
  recordFromNodeArray,
  validateDagShape,
  withRetryLimits,
} from "../shared/validate-dag.js";
