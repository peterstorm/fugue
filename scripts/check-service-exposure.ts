#!/usr/bin/env bun
// Service-exposure check (#69): every service the repository tells someone to
// start listens on loopback only.
//
// A development Redis, MLflow or Ollama has no authentication, so a published
// port on all interfaces hands it to the whole network: a Redis there is a
// remote `CONFIG SET` away from code execution. Docker and podman publish a
// bare `HOST:CONTAINER` on 0.0.0.0, and a bare `redis-server` binds every
// interface too, so the safe spelling has to be written each time. This check
// reads every tracked artifact that starts a service and refuses any that does
// not bind loopback:
//
//   - compose files (a YAML document with a top-level `services` map): each
//     `ports` entry, in short (`IP:HOST:CONTAINER`) or long (`host_ip`) syntax;
//   - shell commands in scripts, workflow YAML and markdown code fences:
//     `docker run`/`podman run` publish flags (`-p`, `--publish`, `-P`), and
//     `redis-server` invocations, which need `--bind` with loopback addresses
//     only (or `--port 0`, which turns TCP off).
//
// Historical records (ADRs, plans, spikes, reviews, the changelogs, agent
// state) describe what happened rather than what to run, and are not read.
//
// Classification is pure (`publishSpecExposure`, `composePortExposure`,
// `redisServerExposure`, `scanArtifact`); `runCli` is the shell that lists the
// tracked files, reads them and prints the findings.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { match } from "ts-pattern";

/** Where a service listens, as far as its artifact says. */
export type Exposure =
  | { readonly kind: "loopback" }
  | { readonly kind: "exposed"; readonly address: string }
  | { readonly kind: "unreadable"; readonly reason: string };

const LOOPBACK: Exposure = { kind: "loopback" };
const ALL_INTERFACES = "all interfaces";

/** 127.0.0.0/8 and `::1`: the addresses only this machine can reach. */
export const isLoopbackAddress = (address: string): boolean =>
  address === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address);

const addressExposure = (address: string): Exposure =>
  isLoopbackAddress(address) ? LOOPBACK : { kind: "exposed", address };

/**
 * The exposure of a docker/podman short-syntax publish spec:
 * `[IP:][HOST_PORT:]CONTAINER_PORT[/PROTO]`, an IPv6 address in brackets. With
 * no IP the engine binds every interface.
 */
export const publishSpecExposure = (spec: string): Exposure => {
  const ports = spec.replace(/\/[a-z]+$/i, "");
  if (ports.startsWith("[")) {
    const close = ports.indexOf("]");
    if (close === -1 || ports[close + 1] !== ":" || ports.length <= close + 2) return { kind: "unreadable", reason: `publish spec "${spec}"` };
    return addressExposure(ports.slice(1, close));
  }
  const parts = ports.split(":");
  if (parts.some((part, i) => part === "" && !(parts.length === 3 && i === 1))) {
    return { kind: "unreadable", reason: `publish spec "${spec}"` };
  }
  return match(parts.length)
    .with(1, 2, (): Exposure => ({ kind: "exposed", address: ALL_INTERFACES }))
    .with(3, () => addressExposure(parts[0]!))
    .otherwise((): Exposure => ({ kind: "unreadable", reason: `publish spec "${spec}"` }));
};

/** The exposure of one compose `ports` entry: a short-syntax spec, a bare port, or the long syntax. */
export const composePortExposure = (entry: unknown): Exposure => {
  if (typeof entry === "number") return { kind: "exposed", address: ALL_INTERFACES };
  if (typeof entry === "string") return publishSpecExposure(entry);
  if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
    const hostIp: unknown = (entry as Record<string, unknown>)["host_ip"];
    if (hostIp === undefined) return { kind: "exposed", address: ALL_INTERFACES };
    return typeof hostIp === "string" ? addressExposure(hostIp) : { kind: "unreadable", reason: "a non-string host_ip" };
  }
  return { kind: "unreadable", reason: "a ports entry that is not a spec, port or mapping" };
};

/**
 * The exposure of a `redis-server` invocation from its arguments. `--port 0`
 * turns TCP off. Otherwise every `--bind` address must be loopback (Redis 7's
 * optional-address `-` prefix is read through); without `--bind` the server
 * listens on every interface. A config file decides the bind address itself,
 * which this check cannot see.
 */
export const redisServerExposure = (args: readonly string[]): Exposure => {
  if (args.length > 0 && !args[0]!.startsWith("--")) {
    return { kind: "unreadable", reason: `a config file (${args[0]}) decides the bind address` };
  }
  const portAt = args.indexOf("--port");
  if (portAt !== -1 && args[portAt + 1] === "0") return LOOPBACK;
  const bindAt = args.indexOf("--bind");
  if (bindAt === -1) return { kind: "exposed", address: `${ALL_INTERFACES} (no --bind)` };
  const afterBind = args.slice(bindAt + 1);
  const nextFlag = afterBind.findIndex((a) => a.startsWith("--"));
  const addresses = nextFlag === -1 ? afterBind : afterBind.slice(0, nextFlag);
  if (addresses.length === 0) return { kind: "unreadable", reason: "--bind with no address" };
  const exposed = addresses.map((a) => a.replace(/^-/, "")).find((a) => !isLoopbackAddress(a));
  return exposed === undefined ? LOOPBACK : { kind: "exposed", address: exposed };
};

/**
 * The exposures of a `docker run`/`podman run` from its arguments (after
 * `run`): one per publish flag. `-P`/`--publish-all` publishes every exposed
 * port on all interfaces.
 */
export const containerRunExposures = (args: readonly string[]): readonly Exposure[] =>
  args.flatMap((arg, i): readonly Exposure[] => {
    if (arg === "-P" || arg === "--publish-all") return [{ kind: "exposed", address: ALL_INTERFACES }];
    if (arg === "-p" || arg === "--publish") {
      const spec = args[i + 1];
      return [spec === undefined ? { kind: "unreadable", reason: `${arg} with no spec` } : publishSpecExposure(spec)];
    }
    if (arg.startsWith("--publish=")) return [publishSpecExposure(arg.slice("--publish=".length))];
    if (/^-p[^-]/.test(arg)) return [publishSpecExposure(arg.slice(2))];
    return [];
  });

/** A service an artifact starts somewhere other than loopback, or cannot be shown to. */
export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly subject: string;
  readonly exposure: Exclude<Exposure, { kind: "loopback" }>;
}

/** One shell command, its continuation lines joined, at the line it starts on. */
interface Command {
  readonly line: number;
  readonly text: string;
}

/** Shell words, quotes stripped; good enough for the flags this check reads. */
const words = (text: string): readonly string[] =>
  [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");

const COMMAND_PREFIXES: ReadonlySet<string> = new Set(["sudo", "nohup", "exec", "command", "env"]);

/** The command word and its arguments, past `sudo`/`nohup`/`exec`/`command` and `VAR=value` prefixes. */
const commandWords = (segment: string): readonly string[] => {
  const all = words(segment);
  const start = all.findIndex((w) => !COMMAND_PREFIXES.has(w) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  return start === -1 ? [] : all.slice(start);
};

/** The exposures one command starts, each with the subject a finding names. */
const commandExposures = (command: Command): readonly { readonly subject: string; readonly exposure: Exposure }[] =>
  command.text
    .split(/&&|\|\||;|\||\$\(|`/)
    .flatMap((segment) => {
      const [program, ...args] = commandWords(segment.replace(/\)\s*$/, ""));
      if (program === "redis-server") return [{ subject: "redis-server", exposure: redisServerExposure(args) }];
      if (program === "docker" || program === "podman") {
        const runAt = args[0] === "run" ? 1 : args[0] === "container" && args[1] === "run" ? 2 : -1;
        if (runAt === -1) return [];
        return containerRunExposures(args.slice(runAt)).map((exposure) => ({ subject: `${program} run`, exposure }));
      }
      return [];
    });

/** Join `\`-continued lines into commands, skipping blank and comment lines. */
const commandsOf = (lines: readonly { readonly line: number; readonly text: string }[]): readonly Command[] => {
  const commands: Command[] = [];
  let pending: Command | undefined;
  for (const { line, text } of lines) {
    const trimmed = text.trim();
    if (pending === undefined && (trimmed === "" || trimmed.startsWith("#"))) continue;
    const body = trimmed.endsWith("\\") ? trimmed.slice(0, -1) : trimmed;
    pending = pending === undefined ? { line, text: body } : { line: pending.line, text: `${pending.text} ${body}` };
    if (!trimmed.endsWith("\\")) {
      commands.push(pending);
      pending = undefined;
    }
  }
  if (pending !== undefined) commands.push(pending);
  return commands;
};

const numbered = (text: string): readonly { readonly line: number; readonly text: string }[] =>
  text.split("\n").map((t, i) => ({ line: i + 1, text: t }));

/** The lines inside markdown code fences: the only markdown text that is a command. */
const fencedLines = (text: string): readonly { readonly line: number; readonly text: string }[] => {
  let inFence = false;
  return numbered(text).filter(({ text: t }) => {
    if (/^\s*(```|~~~)/.test(t)) {
      inFence = !inFence;
      return false;
    }
    return inFence;
  });
};

/** The compose `ports` findings of a YAML document with a top-level `services` map. */
const composeFindings = (file: string, text: string): readonly Finding[] => {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch {
    return [];
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return [];
  const services: unknown = (doc as Record<string, unknown>)["services"];
  if (typeof services !== "object" || services === null || Array.isArray(services)) return [];
  const lines = text.split("\n");
  return Object.entries(services as Record<string, unknown>).flatMap(([name, service]): readonly Finding[] => {
    const ports: unknown = typeof service === "object" && service !== null ? (service as Record<string, unknown>)["ports"] : undefined;
    if (!Array.isArray(ports)) return [];
    const serviceLine = lines.findIndex((l) => new RegExp(`^\\s+${name}:\\s*$`).test(l)) + 1;
    return ports.flatMap((entry): readonly Finding[] => {
      const exposure = composePortExposure(entry);
      return exposure.kind === "loopback" ? [] : [{ file, line: serviceLine, subject: `compose service ${name}`, exposure }];
    });
  });
};

/** Every finding in one tracked artifact, read by its kind. */
export const scanArtifact = (file: string, text: string): readonly Finding[] => {
  const lines = file.endsWith(".md") ? fencedLines(text) : numbered(text);
  const commandFindings = commandsOf(lines).flatMap((command) =>
    commandExposures(command).flatMap(({ subject, exposure }): readonly Finding[] =>
      exposure.kind === "loopback" ? [] : [{ file, line: command.line, subject, exposure }]),
  );
  const isYaml = file.endsWith(".yml") || file.endsWith(".yaml");
  return isYaml ? [...composeFindings(file, text), ...commandFindings] : commandFindings;
};

/** Historical records: what happened, not what to run. */
const HISTORICAL = /^(docs\/(adr|plans|spikes|reviews)\/|\.claude\/|.*CHANGELOG\.md$)/;

/** The tracked artifacts this check reads. */
export const isScannedArtifact = (file: string): boolean =>
  /\.(sh|md|ya?ml)$/.test(file) && !HISTORICAL.test(file);

export const describeFinding = (finding: Finding): string =>
  match(finding.exposure)
    .with({ kind: "exposed" }, ({ address }) =>
      `${finding.file}:${finding.line}: ${finding.subject} listens on ${address}; bind it to 127.0.0.1`)
    .with({ kind: "unreadable" }, ({ reason }) =>
      `${finding.file}:${finding.line}: ${finding.subject} cannot be shown to bind loopback: ${reason}`)
    .exhaustive();

/** The shell: list the tracked artifacts, scan them, print, exit non-zero on any finding. */
export const runCli = (root: string): number => {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
  if (listed.exitCode !== 0) {
    console.error(`check-service-exposure: git ls-files failed: ${listed.stderr.toString()}`);
    return 2;
  }
  const files = listed.stdout.toString().split("\0").filter((f) => f !== "" && isScannedArtifact(f));
  const findings = files.flatMap((file) => scanArtifact(file, readFileSync(resolve(root, file), "utf8")));
  for (const finding of findings) console.error(describeFinding(finding));
  if (findings.length > 0) return 1;
  console.log(`check-service-exposure: ${files.length} artifacts, every started service binds loopback`);
  return 0;
};

if (import.meta.main) process.exit(runCli(resolve(import.meta.dir, "..")));
