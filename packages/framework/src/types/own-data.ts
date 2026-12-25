/**
 * The defence against hostile values crossing an extension boundary (broker
 * plugins, LLM clients, pricing models, persisted records): read through
 * property descriptors and accept only own data properties, since an accessor
 * can answer differently on each read, throw, or be revoked.
 *
 * Failures are structured data; each call site renders its own wording.
 */

import { type Result, ok, err } from "./result.js";

/** Why a value could not be read as own data. */
export type OwnDataFailure =
  /** Not an object (or callable) at all. */
  | { readonly kind: "not-an-object" }
  /** The whole value threw on inspection — a revoked Proxy, a hostile trap. */
  | { readonly kind: "uninspectable"; readonly cause: unknown }
  /** Present, but an accessor or inherited rather than an own data property. */
  | { readonly kind: "not-own-data"; readonly key: PropertyKey }
  /** Not an array where one was required. */
  | { readonly kind: "not-an-array" }
  /** `length` was absent, an accessor, or not a non-negative safe integer. */
  | { readonly kind: "bad-length" }
  /** Own keys beyond a dense `0..length-1` index set (a sparse/decorated array). */
  | { readonly kind: "not-dense" }
  /** Fewer elements than the caller requires. */
  | { readonly kind: "too-short"; readonly length: number };

/**
 * Object-like in the sense this boundary cares about: a callable carries own
 * properties too, so refusing functions here would reject valid client objects.
 */
export const isObjectLike = (value: unknown): value is object =>
  (typeof value === "object" && value !== null) || typeof value === "function";

// `Object.hasOwn`, not `in`: `in` consults the descriptor's prototype chain.
const isDataDescriptor = (
  descriptor: PropertyDescriptor | undefined,
): descriptor is PropertyDescriptor & { readonly value: unknown } =>
  descriptor !== undefined && Object.hasOwn(descriptor, "value");

/**
 * Read one required own data property; `undefined` collapses "absent" and
 * "accessor". For an optional field use `readOptionalOwnDataProperty`, or a
 * hostile accessor reads as absent.
 */
export const readOwnDataProperty = (
  value: object,
  key: PropertyKey,
): { readonly value: unknown } | undefined => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return isDataDescriptor(descriptor) ? { value: descriptor.value } : undefined;
};

/** How an optional own-data field was present: `absent` is valid, `accessor` is malformed. */
export type OptionalOwnData =
  | { readonly kind: "absent" }
  | { readonly kind: "accessor" }
  | { readonly kind: "data"; readonly value: unknown };

/** Read one optional own data property, preserving absent-vs-accessor. */
export const readOptionalOwnDataProperty = (
  value: object,
  key: PropertyKey,
): OptionalOwnData => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return { kind: "absent" };
  return isDataDescriptor(descriptor)
    ? { kind: "data", value: descriptor.value }
    : { kind: "accessor" };
};

/** `readOwnDataProperty` as a `Result`, for callers already on that rail. */
export const ownDataValue = (
  value: object,
  key: PropertyKey,
): Result<unknown, OwnDataFailure> => {
  const read = readOwnDataProperty(value, key);
  return read !== undefined ? ok(read.value) : err({ kind: "not-own-data", key });
};

/** Every own property descriptor, or the reason the value could not be read. */
export const ownDescriptors = (
  value: unknown,
): Result<Record<PropertyKey, PropertyDescriptor>, OwnDataFailure> => {
  if (!isObjectLike(value)) return err({ kind: "not-an-object" });
  try {
    return ok(
      Object.getOwnPropertyDescriptors(value) as Record<PropertyKey, PropertyDescriptor>,
    );
  } catch (cause) {
    return err({ kind: "uninspectable", cause });
  }
};

/** Does `value` carry EXACTLY `expected` as its own keys — no more, no fewer? */
export const hasExactOwnKeys = (
  descriptors: Record<PropertyKey, PropertyDescriptor>,
  expected: readonly string[],
): boolean => {
  const keys = Reflect.ownKeys(descriptors);
  return keys.length === expected.length &&
    keys.every((key) => typeof key === "string" && expected.includes(key));
};

/** Copy every own data property into a null-prototype frozen snapshot the author can no longer change. */
export const snapshotOwnDataObject = (
  value: unknown,
): Result<Readonly<Record<PropertyKey, unknown>>, OwnDataFailure> => {
  const descriptors = ownDescriptors(value);
  if (!descriptors.ok) return descriptors;
  const snapshot: Record<PropertyKey, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(descriptors.value)) {
    const descriptor = descriptors.value[key];
    if (!isDataDescriptor(descriptor)) {
      return err({ kind: "not-own-data", key });
    }
    Object.defineProperty(snapshot, key, {
      value: descriptor.value,
      enumerable: descriptor.enumerable === true,
      configurable: false,
      writable: false,
    });
  }
  return ok(Object.freeze(snapshot));
};

/**
 * Snapshot a dense own-data array: `length` plus exactly the data indices
 * `0..length-1`. `Array.isArray` says nothing about holes, extra keys or
 * accessor-backed indices.
 */
export const snapshotOwnDataArray = (
  value: unknown,
  minLength = 0,
): Result<readonly unknown[], OwnDataFailure> => {
  // Even `Array.isArray` throws on a revoked Proxy.

  try {
    if (!Array.isArray(value)) return err({ kind: "not-an-array" });
  } catch (cause) {
    return err({ kind: "uninspectable", cause });
  }
  const descriptors = ownDescriptors(value);
  if (!descriptors.ok) return descriptors;

  const lengthDescriptor = descriptors.value.length;
  if (!isDataDescriptor(lengthDescriptor)) {
    return err({ kind: "bad-length" });
  }
  const length: unknown = lengthDescriptor.value;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
    return err({ kind: "bad-length" });
  }
  if (length < minLength) return err({ kind: "too-short", length });

  const keys = Reflect.ownKeys(descriptors.value);
  const canonicalIndices = keys.every((key) => {
    if (key === "length") return true;
    if (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key)) return false;
    return Number(key) < length;
  });
  if (keys.length !== length + 1 || !canonicalIndices) return err({ kind: "not-dense" });

  const snapshot: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = descriptors.value[String(index)];
    if (!isDataDescriptor(descriptor)) {
      return err({ kind: "not-own-data", key: String(index) });
    }
    snapshot.push(descriptor.value);
  }
  return ok(Object.freeze(snapshot));
};
