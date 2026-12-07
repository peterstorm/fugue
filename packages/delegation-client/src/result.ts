/**
 * The one result shape, structurally the same as `@fuguejs/framework`'s, kept
 * local so a browser bundle of this client never pulls in the runtime.
 */

export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });
