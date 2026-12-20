/**
 * The domain's read-only collections, for values whose invariant was checked at
 * construction (a run's access, the custody keyring). `Object.freeze` alone does
 * not do this: a frozen Map or Set still writes through `set`/`add`, `delete`
 * and `clear`. Pure. Two shapes:
 *
 *   - frozenMapOf / frozenSetOf: a copy that is still a real Map or Set, so
 *     reads, `instanceof` and deep equality are unchanged (a run's access is
 *     compared by value). Its own mutators refuse once built. Limit: entries
 *     live in engine-internal slots, so a deliberate
 *     `Map.prototype.set.call(frozen, k, v)` still writes; nothing in the host
 *     calls a mutating intrinsic on a domain value.
 *
 *   - copyingMapOf: a view owning private copies and answering a copy on every
 *     read, for values that cannot be frozen (a Uint8Array key). It is no Map,
 *     so no intrinsic reaches its entries. It exposes no entries as properties,
 *     so any two views deep-compare equal: use it only for values nothing
 *     compares by content.
 */

/** The copies whose mutators refuse: filled while constructing, sealed before the constructor returns. */
const sealed = new WeakSet<object>();

const refuse = (): never => {
  throw new TypeError("a frozen collection refuses every mutation");
};

class FrozenMap<K, V> extends Map<K, V> {
  constructor(entries: Iterable<readonly [K, V]>) {
    // Map's constructor fills itself through `set`, which accepts until the instance is sealed.
    super(entries);
    sealed.add(this);
    Object.freeze(this);
  }

  override set(key: K, value: V): this {
    return sealed.has(this) ? refuse() : super.set(key, value);
  }

  override delete(): boolean {
    return refuse();
  }

  override clear(): void {
    refuse();
  }
}

class FrozenSet<T> extends Set<T> {
  constructor(values: Iterable<T>) {
    // Set's constructor fills itself through `add`, which accepts until the instance is sealed.
    super(values);
    sealed.add(this);
    Object.freeze(this);
  }

  override add(value: T): this {
    return sealed.has(this) ? refuse() : super.add(value);
  }

  override delete(): boolean {
    return refuse();
  }

  override clear(): void {
    refuse();
  }
}

/** A read-only view over privately owned copies: no write method, a copy on every read, frozen. */
class CopyingMap<K, V> implements ReadonlyMap<K, V> {
  readonly #entries: ReadonlyMap<K, V>;
  readonly #copy: (value: V) => V;

  constructor(entries: ReadonlyMap<K, V>, copy: (value: V) => V) {
    this.#entries = new Map([...entries].map(([key, value]) => [key, copy(value)]));
    this.#copy = copy;
    Object.freeze(this);
  }

  get size(): number {
    return this.#entries.size;
  }

  has(key: K): boolean {
    return this.#entries.has(key);
  }

  get(key: K): V | undefined {
    const value = this.#entries.get(key);
    return value === undefined ? undefined : this.#copy(value);
  }

  forEach(callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void): void {
    for (const [key, value] of this.#copies()) callback(value, key, this);
  }

  entries(): MapIterator<[K, V]> {
    return this.#copies().entries();
  }

  keys(): MapIterator<K> {
    return this.#copies().keys();
  }

  values(): MapIterator<V> {
    return this.#copies().values();
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }

  #copies(): Map<K, V> {
    return new Map([...this.#entries].map(([key, value]) => [key, this.#copy(value)]));
  }
}

/** A frozen copy of `map`: the same entries in the same order, refusing every mutation through its own methods. */
export const frozenMapOf = <K, V>(map: ReadonlyMap<K, V>): ReadonlyMap<K, V> => new FrozenMap(map);

/** A frozen copy of `set`: the same values in the same order, refusing every mutation through its own methods. */
export const frozenSetOf = <T>(set: ReadonlySet<T>): ReadonlySet<T> => new FrozenSet(set);

/** A read-only view of `map` owning and answering `copy` of each value. Not deep-comparable by content (see the module header). */
export const copyingMapOf = <K, V>(map: ReadonlyMap<K, V>, copy: (value: V) => V): ReadonlyMap<K, V> => new CopyingMap(map, copy);
