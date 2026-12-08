/**
 * Compile-time type pins, shared by the host's tests. Each predicate is decided
 * by the compiler; a test states its facts as one exported `Pins<[…]>` type, so
 * a fact that stops holding fails `bun run typecheck` and nothing runs. A pin
 * file need not be typechecked as a root: every test file that imports this one
 * is, and the facts are checked where they are written.
 *
 *   export type GatePins = Pins<[Refuses<ResourceAudience, string>, Equals<A, B>]>;
 */

/** `true` when every value of type `V` is assignable to `T` (a union `V` only when each member is). */
export type Accepts<T, V> = [V] extends [T] ? true : false;

/** `true` when some value of type `V` is not assignable to `T`: what a `@ts-expect-error` on `const t: T = v` asserts. */
export type Refuses<T, V> = [V] extends [T] ? false : true;

/** `true` when `A` and `B` are the same type, not merely mutually assignable (an `any` is no match). */
export type Equals<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;

/** Compiles only when every pin is `true`. */
export type Pins<T extends readonly true[]> = T;
