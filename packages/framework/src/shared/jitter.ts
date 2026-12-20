// Symmetric jitter (`±jitterRatio`) around a backoff delay, with an explicit RNG.
// The default ratio is defined once here: both the compiled machine and the
// executor's sleep path read retry delays.

export const DEFAULT_JITTER_RATIO = 0.2;

export const applyJitter = (
  delayMs: number,
  jitterRatio: number,
  random: () => number,
): number => {
  const jitter = (random() * 2 - 1) * jitterRatio;
  return Math.round(delayMs * (1 + jitter));
};
