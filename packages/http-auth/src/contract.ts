// Type-only contract for @fuguejs/http-auth. Importing from this subpath pulls
// no runtime code, so DAGs can name the capability shape without depending on
// the adapter at runtime.

export type {
  AuthedHttpCapability,
  AuthedRequestOpts,
  AuthedBodyRequestOpts,
} from "./client.js";
