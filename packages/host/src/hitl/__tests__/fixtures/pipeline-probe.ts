/** Measures how many calls to one labelled async seam overlap, proving a pipeline issues them together. */

export type ConcurrencyProbe = {
  readonly measured: <T>(label: string, work: () => Promise<T>) => Promise<T>;
  readonly peak: (label: string) => number;
};

export const createConcurrencyProbe = (): ConcurrencyProbe => {
  const active = new Map<string, number>();
  const peaks = new Map<string, number>();
  const measured = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
    const next = (active.get(label) ?? 0) + 1;
    active.set(label, next);
    peaks.set(label, Math.max(peaks.get(label) ?? 0, next));
    await Bun.sleep(5);
    try {
      return await work();
    } finally {
      active.set(label, (active.get(label) ?? 1) - 1);
    }
  };
  return { measured, peak: (label) => peaks.get(label) ?? 0 };
};
