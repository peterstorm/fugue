/** Code-unit order: the same on every host, unlike a locale comparison. */
export const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
