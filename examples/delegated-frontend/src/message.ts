/** A thrown value's message: an Error's own, anything else as a string. Pure. */
export const messageOf = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown));
