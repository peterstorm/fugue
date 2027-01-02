/**
 * Shared deterministic fakes and stream-json fixture builders for CLI LLM
 * runner and client tests.
 */

import type {
  CliFsPort,
  CliProcessPort,
  CliRunnerDeps,
  CliSpawnedProcess,
  KillGroupOptions,
} from "../cli-llm-runner.js";

const ENCODER = new TextEncoder();

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

export const makeDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

export const streamFromChunks = (chunks: readonly string[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(ENCODER.encode(chunk));
      controller.close();
    },
  });

export const streamFromText = (text: string): ReadableStream<Uint8Array> =>
  streamFromChunks(text.length > 0 ? [text] : []);

export const createPullStream = (
  chunks: readonly Uint8Array[],
): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly pulledCount: () => number;
  readonly reachedEof: () => boolean;
} => {
  let index = 0;
  let eof = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index];
      if (next === undefined) {
        eof = true;
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(next);
    },
  });
  return { stream, pulledCount: () => index, reachedEof: () => eof };
};

export const createHangingStream = (
  initialChunk?: string,
): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancelled: () => boolean;
} => {
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (initialChunk !== undefined) controller.enqueue(ENCODER.encode(initialChunk));
    },
    cancel() {
      wasCancelled = true;
    },
  });
  return { stream, cancelled: () => wasCancelled };
};

export interface FakeFsOpts {
  readonly failRmDir?: boolean;
  readonly onMkdtemp?: () => Promise<void> | void;
  readonly onMkdir?: (dir: string) => Promise<void> | void;
  readonly onWriteFile?: (filePath: string) => Promise<void> | void;
  readonly onRmDir?: (dir: string) => Promise<void> | void;
}

export interface FakeFsState {
  readonly fs: CliFsPort;
  readonly createdDirs: string[];
  readonly removedDirs: string[];
  readonly writtenFiles: Array<{ readonly path: string; readonly content: string; readonly mode: number }>;
  readonly madeDirs: string[];
}

export const createFakeFsPort = (opts: FakeFsOpts = {}): FakeFsState => {
  let seq = 0;
  const createdDirs: string[] = [];
  const removedDirs: string[] = [];
  const writtenFiles: Array<{ readonly path: string; readonly content: string; readonly mode: number }> = [];
  const madeDirs: string[] = [];

  const fs: CliFsPort = {
    mkdtemp: async (prefix) => {
      await opts.onMkdtemp?.();
      seq += 1;
      const dir = `${prefix}${seq}`;
      createdDirs.push(dir);
      return dir;
    },
    mkdir: async (dir) => {
      await opts.onMkdir?.(dir);
      madeDirs.push(dir);
    },
    writeFile: async (filePath, content, mode) => {
      await opts.onWriteFile?.(filePath);
      writtenFiles.push({ path: filePath, content, mode });
    },
    rmDir: async (dir) => {
      removedDirs.push(dir);
      await opts.onRmDir?.(dir);
      if (opts.failRmDir) throw new Error("cleanup failed");
    },
  };
  return { fs, createdDirs, removedDirs, writtenFiles, madeDirs };
};

export interface SpawnCall {
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface FakeProcessSpec {
  readonly pid?: number;
  readonly exitCode?: number;
  readonly stdout?: string | ReadableStream<Uint8Array>;
  readonly stderr?: string | ReadableStream<Uint8Array>;
  readonly onStdinWrite?: (data: string | Uint8Array) => void;
  readonly stdinEnd?: () => void;
  readonly exited?: Promise<number>;
}

export const makeFakeSpawnedProcess = (spec: FakeProcessSpec = {}): {
  readonly proc: CliSpawnedProcess;
  readonly stdinChunks: string[];
  readonly writeCount: () => number;
} => {
  const stdinChunks: string[] = [];
  let writes = 0;
  const decoder = new TextDecoder();
  const stdout =
    typeof spec.stdout === "string" ? streamFromText(spec.stdout) : (spec.stdout ?? streamFromText(""));
  const stderr =
    typeof spec.stderr === "string" ? streamFromText(spec.stderr) : (spec.stderr ?? streamFromText(""));

  const proc: CliSpawnedProcess = {
    pid: spec.pid ?? 4242,
    stdin: {
      write: (data) => {
        writes += 1;
        spec.onStdinWrite?.(data);
        const text = typeof data === "string" ? data : decoder.decode(data);
        stdinChunks.push(text);
        return ENCODER.encode(text).byteLength;
      },
      end: () => {
        spec.stdinEnd?.();
      },
    },
    stdout,
    stderr,
    exited: spec.exited ?? Promise.resolve(spec.exitCode ?? 0),
  };
  return { proc, stdinChunks, writeCount: () => writes };
};

export interface RecordedKill {
  readonly pid: number;
  readonly signal: "SIGTERM" | "SIGKILL";
  readonly leaderExited?: boolean | undefined;
}

export const createFakeProcessPort = (
  handler: (call: SpawnCall, index: number) => CliSpawnedProcess,
): {
  readonly process: CliProcessPort;
  readonly spawns: SpawnCall[];
  readonly kills: RecordedKill[];
} => {
  const spawns: SpawnCall[] = [];
  const kills: RecordedKill[] = [];
  const processPort: CliProcessPort = {
    spawn: (opts) => {
      const idx = spawns.length;
      spawns.push(opts);
      return handler(opts, idx);
    },
    killProcessGroup: (pid, signal, opts?: KillGroupOptions) => {
      kills.push({ pid, signal, ...(opts?.leaderExited === undefined ? {} : { leaderExited: opts.leaderExited }) });
    },
  };
  return { process: processPort, spawns, kills };
};

export const createFakeRunnerDeps = (
  handler: (call: SpawnCall, index: number) => CliSpawnedProcess,
  overrides: Partial<Omit<CliRunnerDeps, "process" | "fs">> & { readonly fsOpts?: FakeFsOpts } = {},
): {
  readonly deps: CliRunnerDeps;
  readonly fsState: FakeFsState;
  readonly spawns: SpawnCall[];
  readonly kills: RecordedKill[];
} => {
  const { fsOpts, ...runnerOverrides } = overrides;
  const fsState = createFakeFsPort(fsOpts);
  const procState = createFakeProcessPort(handler);
  return {
    deps: {
      process: procState.process,
      fs: fsState.fs,
      tmpDirPrefix: "/fake-tmp/fugue-cli-",
      ...runnerOverrides,
    },
    fsState,
    spawns: procState.spawns,
    kills: procState.kills,
  };
};

export const toNdjson = (...frames: readonly unknown[]): string =>
  `${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`;

export const claudeStructuredStdout = (
  structuredOutput: unknown,
  opts: {
    readonly thinking?: string;
    readonly usage?: Readonly<Record<string, number>>;
  } = {},
): string =>
  toNdjson(
    { type: "system", subtype: "init", tools: [], mcp_servers: [] },
    ...(opts.thinking === undefined
      ? []
      : [{ type: "assistant", message: { content: [{ type: "thinking", thinking: opts.thinking }] } }]),
    {
      type: "result",
      subtype: "success",
      structured_output: structuredOutput,
      ...(opts.usage === undefined ? {} : { usage: opts.usage }),
    },
  );

export const piAssistantStdout = (
  text: string,
  opts: {
    readonly thinking?: string;
    readonly usage?: Readonly<Record<string, number>>;
    readonly stopReason?: string;
  } = {},
): string =>
  toNdjson(
    { type: "message_end", message: { role: "user", content: "echoed user prompt" } },
    {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: opts.stopReason ?? "stop",
        content: [
          ...(opts.thinking === undefined ? [] : [{ type: "thinking", thinking: opts.thinking }]),
          { type: "text", text },
        ],
        ...(opts.usage === undefined ? {} : { usage: opts.usage }),
      },
    },
  );

export const agyAnswerStdout = (
  steps: readonly Readonly<Record<string, unknown>>[],
  resultFrame: Readonly<Record<string, unknown>> = { type: "result", status: "SUCCESS" },
): string => toNdjson(...steps.map((step) => ({ step })), resultFrame);

export const codedError = (message: string, code: string): Error & { code: string } => {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
};
