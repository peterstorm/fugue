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

/**
 * 127.0.0.0/8 and `::1`: the addresses only this machine can reach. These are
 * bind addresses as docker, podman and redis-server take them (a bare IPv6, no
 * names). The host's `REDIS_URL` posture (`redis-credential-posture.ts`) reads
 * URL hostnames instead, so it also accepts `localhost` and a bracketed `[::1]`;
 * the two predicates differ by input grammar, not by what counts as loopback.
 */
export const isLoopbackAddress = (address: string): boolean =>
  address === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address);

const addressExposure = (address: string): Exposure =>
  isLoopbackAddress(address) ? LOOPBACK : { kind: "exposed", address };

/** `value` as a string-keyed record when it is a plain object (a YAML mapping). */
const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * The exposure of a docker/podman short-syntax publish spec:
 * `[IP:][HOST_PORT:]CONTAINER_PORT[/PROTO]`, an IPv6 address in brackets. With
 * no IP the engine binds every interface.
 */
export const publishSpecExposure = (spec: string): Exposure => {
  const unreadable: Exposure = { kind: "unreadable", reason: `publish spec "${spec}"` };
  const ports = spec.replace(/\/[a-z]+$/i, "");
  if (ports.startsWith("[")) {
    const close = ports.indexOf("]");
    if (close === -1 || ports[close + 1] !== ":" || ports.length <= close + 2) return unreadable;
    return addressExposure(ports.slice(1, close));
  }
  const parts = ports.split(":");
  if (parts.some((part, i) => part === "" && !(parts.length === 3 && i === 1))) return unreadable;
  return match(parts.length)
    .with(1, 2, (): Exposure => ({ kind: "exposed", address: ALL_INTERFACES }))
    .with(3, () => addressExposure(parts[0]!))
    .otherwise(() => unreadable);
};

/** The exposure of one compose `ports` entry: a short-syntax spec, a bare port, or the long syntax. */
export const composePortExposure = (entry: unknown): Exposure => {
  if (typeof entry === "number") return { kind: "exposed", address: ALL_INTERFACES };
  if (typeof entry === "string") return publishSpecExposure(entry);
  const longSyntax = asRecord(entry);
  if (longSyntax === undefined) return { kind: "unreadable", reason: "a ports entry that is not a spec, port or mapping" };
  const hostIp = longSyntax["host_ip"];
  if (hostIp === undefined) return { kind: "exposed", address: ALL_INTERFACES };
  return typeof hostIp === "string" ? addressExposure(hostIp) : { kind: "unreadable", reason: "a non-string host_ip" };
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

/** The finding an exposure makes, if any: loopback makes none. */
const findingsOf = (file: string, line: number, subject: string, exposure: Exposure): readonly Finding[] =>
  exposure.kind === "loopback" ? [] : [{ file, line, subject, exposure }];

/** A source line, or a shell command with its continuation lines joined, at the line it starts on. */
interface SourceLine {
  readonly line: number;
  readonly text: string;
}

/** Shell words, quotes stripped; good enough for the flags this check reads. */
const words = (text: string): readonly string[] =>
  [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");

const COMMAND_PREFIXES: ReadonlySet<string> = new Set(["sudo", "nohup", "exec", "command", "env"]);

/** The command word and its arguments, past `sudo`/`nohup`/`exec`/`command`/`env` and `VAR=value` prefixes. */
const commandWords = (segment: string): readonly string[] => {
  const all = words(segment);
  const start = all.findIndex((w) => !COMMAND_PREFIXES.has(w) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  return start === -1 ? [] : all.slice(start);
};

/** The exposures one command starts, each with the subject a finding names. */
const commandExposures = (command: SourceLine): readonly { readonly subject: string; readonly exposure: Exposure }[] =>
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
const commandsOf = (lines: readonly SourceLine[]): readonly SourceLine[] => {
  const commands: SourceLine[] = [];
  let pending: SourceLine | undefined;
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

const numbered = (text: string): readonly SourceLine[] => text.split("\n").map((t, i) => ({ line: i + 1, text: t }));

/** The lines inside markdown code fences: the only markdown text that is a command. */
const fencedLines = (text: string): readonly SourceLine[] => {
  let inFence = false;
  return numbered(text).filter(({ text: t }) => {
    if (/^\s*(```|~~~)/.test(t)) {
      inFence = !inFence;
      return false;
    }
    return inFence;
  });
};

/** The 1-based line of a top-level `services:` key, if the text has one in block style. */
const servicesLineOf = (lines: readonly string[]): number | undefined => {
  const at = lines.findIndex((l) => /^services:\s*$/.test(l));
  return at === -1 ? undefined : at + 1;
};

/**
 * The 1-based line declaring service `name` under `services:` (block style,
 * plain or quoted key), else the `services:` line itself, else line 1.
 */
const serviceLineOf = (lines: readonly string[], name: string): number => {
  const services = servicesLineOf(lines) ?? 1;
  const keys = new Set([`${name}:`, `"${name}":`, `'${name}':`]);
  const at = lines.findIndex((l, i) => i >= services && /^\s/.test(l) && keys.has(l.trim()));
  return at === -1 ? services : at + 1;
};

/**
 * The findings of a YAML document read as a compose file: one with a
 * top-level `services` map. A file that declares `services:` but does not
 * parse, a `services` that is not a map, and a `ports` that is not a list are
 * each a finding, not a silent skip: their published ports cannot be read.
 */
const composeFindings = (file: string, text: string): readonly Finding[] => {
  const lines = text.split("\n");
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch {
    const services = servicesLineOf(lines);
    return services === undefined
      ? []
      : [{ file, line: services, subject: "compose file", exposure: { kind: "unreadable", reason: "its YAML does not parse" } }];
  }
  const root = asRecord(doc);
  if (root === undefined || root["services"] === undefined) return [];
  const services = asRecord(root["services"]);
  if (services === undefined) {
    return [{ file, line: servicesLineOf(lines) ?? 1, subject: "compose file", exposure: { kind: "unreadable", reason: "services is not a map" } }];
  }
  return Object.entries(services).flatMap(([name, service]): readonly Finding[] => {
    const ports = asRecord(service)?.["ports"];
    if (ports === undefined) return [];
    const line = serviceLineOf(lines, name);
    const subject = `compose service ${name}`;
    if (!Array.isArray(ports)) return findingsOf(file, line, subject, { kind: "unreadable", reason: "ports is not a list" });
    return ports.flatMap((entry) => findingsOf(file, line, subject, composePortExposure(entry)));
  });
};

/** Every finding in one tracked artifact, read by its kind. */
export const scanArtifact = (file: string, text: string): readonly Finding[] => {
  const lines = file.endsWith(".md") ? fencedLines(text) : numbered(text);
  const commandFindings = commandsOf(lines).flatMap((command) =>
    commandExposures(command).flatMap(({ subject, exposure }) => findingsOf(file, command.line, subject, exposure)),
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

/** Where the CLI writes: stdout for the summary, stderr for findings and failures. */
export interface CliOutput {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const consoleOutput: CliOutput = { out: (line) => console.log(line), err: (line) => console.error(line) };

/**
 * The shell: list the tracked artifacts, scan them, print. Exit 0 when nothing
 * is found, 1 on any finding, 2 when the tracked files cannot be listed.
 */
export const runCli = (root: string, output: CliOutput = consoleOutput): number => {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
  if (listed.exitCode !== 0) {
    output.err(`check-service-exposure: git ls-files failed: ${listed.stderr.toString().trim()}`);
    return 2;
  }
  const files = listed.stdout.toString().split("\0").filter((f) => f !== "" && isScannedArtifact(f));
  const findings = files.flatMap((file) => scanArtifact(file, readFileSync(resolve(root, file), "utf8")));
  for (const finding of findings) output.err(describeFinding(finding));
  if (findings.length > 0) return 1;
  output.out(
    `check-service-exposure: ${files.length} artifacts read; every compose port, docker/podman run publish ` +
      "and redis-server invocation in them binds loopback",
  );
  return 0;
};

if (import.meta.main) process.exit(runCli(resolve(import.meta.dir, "..")));
