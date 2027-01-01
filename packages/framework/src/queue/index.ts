// Queue layer barrel. Must not import bullmq, ioredis or queue-bullmq/** (check-imports.ts).

export type {
  QueueBackend,
  QueueHandle,
  WorkerHandle,
  MarkerStore,
  DeadLetterNotifier,
  DeadLetterOpts,
  EnqueueOpts,
  EventLogReader,
  JobRetention,
  QueueOpts,
  WorkerOpts,
  EventLogOpts,
} from "./types.js";

export { attachDeadLetterHandler } from "./dead-letter.js";

export {
  createInMemoryBackend,
  createInMemoryEventLogReader,
  adaptInMemoryJob,
  createInMemoryMarkerStore,
  type InMemoryBackend,
  type InMemoryMarkerStoreHandle,
} from "./in-memory.js";
