/**
 * Read-only copies of a Map or a Set, immutable in fact, not only by type.
 *
 * `Object.freeze` on a Map or a Set leaves its entries writable through
 * `set`/`add`, `delete` and `clear`, so a value whose invariant was checked at
 * construction (a run's access) could still be changed after it by any holder
 * that reached past `ReadonlyMap`. These copies refuse every mutation once
 * built, and the copy cuts the builder's own alias. They stay a Map and a Set
 * (subclasses), so reads, iteration and equality are unchanged. Pure.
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

/** A frozen copy of `map`: the same entries in the same order, refusing every mutation. */
export const frozenMapOf = <K, V>(map: ReadonlyMap<K, V>): ReadonlyMap<K, V> => new FrozenMap(map);

/** A frozen copy of `set`: the same values in the same order, refusing every mutation. */
export const frozenSetOf = <T>(set: ReadonlySet<T>): ReadonlySet<T> => new FrozenSet(set);
