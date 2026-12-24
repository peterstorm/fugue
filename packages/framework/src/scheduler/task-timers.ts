// One timer per task, for a wait of any length.

/** The longest delay `setTimeout` holds, about 25 days: asked for more, it fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface TaskTimers {
  /** Wake the task when the clock reads `dueAt`. */
  armAt(taskId: string, dueAt: Date): void;
  /** Wake the task after `delayMs`, without reading the clock. */
  armAfter(taskId: string, delayMs: number): void;
  disarm(taskId: string): void;
  /** Disarm every task and await the wakes under way. */
  stop(): Promise<void>;
}

/** `onDue` receives the due time of a task armed by `armAt`, and does not reject. Arming a task replaces its timer. */
export function createTaskTimers(
  now: () => Date,
  onDue: (taskId: string, dueAt?: Date) => Promise<void>,
): TaskTimers {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const underWay = new Set<Promise<void>>();

  function set(taskId: string, delayMs: number, then: () => void): void {
    disarm(taskId);
    timers.set(taskId, setTimeout(then, delayMs));
  }

  function wake(taskId: string, dueAt?: Date): void {
    const woken = onDue(taskId, dueAt).finally(() => { underWay.delete(woken); });
    underWay.add(woken);
  }

  // A long wait is made in steps. Each reads the clock again, so time lost in a
  // suspend, or a corrected clock, does not move the fire.
  function armAt(taskId: string, dueAt: Date): void {
    const delayMs = Math.max(0, dueAt.getTime() - now().getTime());
    if (delayMs > MAX_TIMER_MS) set(taskId, MAX_TIMER_MS, () => armAt(taskId, dueAt));
    else set(taskId, delayMs, () => wake(taskId, dueAt));
  }

  function disarm(taskId: string): void {
    clearTimeout(timers.get(taskId));
    timers.delete(taskId);
  }

  return {
    armAt,
    armAfter: (taskId, delayMs) => set(taskId, delayMs, () => wake(taskId)),
    disarm,
    stop: async () => {
      [...timers.keys()].forEach(disarm);
      await Promise.allSettled([...underWay]);
      // A wake that was under way may have armed its task again.
      [...timers.keys()].forEach(disarm);
    },
  };
}
