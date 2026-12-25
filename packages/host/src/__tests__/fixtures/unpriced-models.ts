import { unpricedModels } from "@fuguejs/framework";
import type { UnpricedModels } from "@fuguejs/framework";

/** The canonical list of the given names, which are never none. */
export const modelsOf = (...names: readonly [string, ...string[]]): UnpricedModels =>
  unpricedModels(names)!;
