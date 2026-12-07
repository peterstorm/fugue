/**
 * A leak detector for tests: the strings reachable from a value that hold a
 * secret. A leak test asserts `stringsContaining(value, secrets)` is empty, so
 * the assertion is only as strong as the walk; its positive controls, which
 * show it finds a copy wherever one can sit, are `../secret-walk.test.ts`.
 *
 * Reachable means: every own property of a plain object or array, enumerable
 * or not and symbol-keyed included (its string keys count as strings too),
 * every key and value of a Map, and every member of a Set. Each object is
 * visited once, so a cycle ends.
 *
 * Functions are opaque: a closure's captured variables cannot be read, so a
 * function is never walked. Any other object (a class instance, a Date, a
 * Promise) is refused with a thrown error rather than walked: its state may
 * sit in private `#fields` or internal slots no walk can see, and skipping it
 * would let an unwalkable container pass silently.
 */

/** The containers the walk can see all of: a plain object, an array, a Map, a Set. */
const isWalkable = (value: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype || Array.isArray(value) || value instanceof Map || value instanceof Set;
};

/** Every string reachable from `value`. */
const stringsIn = (value: unknown, seen: Set<object>): readonly string[] => {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object" || seen.has(value)) return [];
  if (!isWalkable(value)) {
    throw new Error(`the secret walk cannot see inside a ${value.constructor?.name ?? "non-plain object"}; walk what it exposes instead`);
  }
  seen.add(value);
  const ownProperties = Reflect.ownKeys(value).flatMap((key): readonly unknown[] => [
    ...(typeof key === "string" ? [key] : []),
    Reflect.get(value, key),
  ]);
  const contents: readonly unknown[] =
    value instanceof Map ? [...value.keys(), ...value.values()] : value instanceof Set ? [...value] : [];
  return [...ownProperties, ...contents].flatMap((child) => stringsIn(child, seen));
};

/**
 * Every string reachable from `value` that holds any of `secrets` anywhere
 * inside it: a `"Bearer <jwt>"` header value or a JSON copy counts, not only
 * the bare secret. At least one secret, and no empty one, which every string
 * would hold.
 */
export const stringsContaining = (value: unknown, secrets: readonly [string, ...string[]]): readonly string[] => {
  if (secrets.some((secret) => secret === "")) throw new Error("an empty secret is held by every string");
  return stringsIn(value, new Set()).filter((s) => secrets.some((secret) => s.includes(secret)));
};
