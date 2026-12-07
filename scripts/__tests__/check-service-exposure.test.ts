// Tests for the service-exposure check (#69). Classification is pure, so each
// rule is driven with plain strings. The publish-spec and redis-server grammars
// are small and finite, so their properties are checked exhaustively over
// enumerated domains (every address kind, port spelling, protocol suffix, flag
// subset and --bind position) rather than sampled. The artifact scan is then
// driven over the exact spellings that exposed a development Redis before #69
// and the loopback spellings that replaced them. The real repository is
// checked by its one gate, `bun run check:service-exposure`.

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redisCredentialPosture } from "../../packages/host/src/domain/redis-credential-posture.ts";
import {
  composePortExposure,
  containerRunExposures,
  describeFinding,
  isLoopbackAddress,
  isScannedArtifact,
  publishSpecExposure,
  redisServerExposure,
  runCli,
  scanArtifact,
} from "../check-service-exposure.ts";

const LOOPBACK_V4 = ["127.0.0.1", "127.0.0.53", "127.255.255.254"] as const;
const NETWORK_V4 = ["0.0.0.0", "10.0.0.5", "192.168.0.28", "128.0.0.1", "126.255.255.255"] as const;
const PORTS = ["6379", "1", "65535", "${REDIS_PORT}", "8000-8010"] as const;
const PROTOS = ["", "/tcp", "/udp"] as const;

/** Every subset of `items`, each in its original order. */
const subsets = <T>(items: readonly T[]): readonly (readonly T[])[] =>
  items.reduce<readonly (readonly T[])[]>((acc, item) => [...acc, ...acc.map((s) => [...s, item])], [[]]);

describe("publishSpecExposure", () => {
  it("binds loopback when the spec names a loopback address, with or without a host port", () => {
    for (const ip of [...LOOPBACK_V4, "[::1]"])
      for (const host of ["", ...PORTS])
        for (const container of PORTS)
          for (const proto of PROTOS) expect(publishSpecExposure(`${ip}:${host}:${container}${proto}`)).toEqual({ kind: "loopback" });
  });

  it("binds every interface when the spec names no address", () => {
    for (const container of PORTS)
      for (const proto of PROTOS) {
        expect(publishSpecExposure(`${container}${proto}`)).toEqual({ kind: "exposed", address: "all interfaces" });
        for (const host of PORTS) {
          expect(publishSpecExposure(`${host}:${container}${proto}`)).toEqual({ kind: "exposed", address: "all interfaces" });
        }
      }
  });

  it("names the network address a spec binds", () => {
    for (const ip of NETWORK_V4)
      for (const host of ["", ...PORTS]) expect(publishSpecExposure(`${ip}:${host}:6379`)).toEqual({ kind: "exposed", address: ip });
    expect(publishSpecExposure("[fd00::1]:6379:6379")).toEqual({ kind: "exposed", address: "fd00::1" });
  });

  it("cannot read an unbracketed IPv6 address or an empty part", () => {
    for (const spec of ["::1:6379:6379", "127.0.0.1:6379:", "[::1]6379", "[::1]:", ":6379:6379"]) {
      expect(publishSpecExposure(spec).kind).toBe("unreadable");
    }
  });
});

describe("composePortExposure", () => {
  it("reads the short syntax, a bare port and the long syntax's host_ip", () => {
    expect(composePortExposure("127.0.0.1:6379:6379")).toEqual({ kind: "loopback" });
    expect(composePortExposure("6379:6379")).toEqual({ kind: "exposed", address: "all interfaces" });
    expect(composePortExposure(6379)).toEqual({ kind: "exposed", address: "all interfaces" });
    expect(composePortExposure({ target: 6379, published: 6379, host_ip: "127.0.0.1" })).toEqual({ kind: "loopback" });
    expect(composePortExposure({ target: 6379, published: 6379 })).toEqual({ kind: "exposed", address: "all interfaces" });
    expect(composePortExposure({ target: 6379, host_ip: "0.0.0.0" })).toEqual({ kind: "exposed", address: "0.0.0.0" });
    expect(composePortExposure(null).kind).toBe("unreadable");
  });
});

/** redis-server flags that say nothing about where it listens. */
const NEUTRAL_FLAGS: readonly (readonly string[])[] = [
  ["--daemonize", "yes"],
  ["--protected-mode", "yes"],
  ["--save", ""],
  ["--appendonly", "no"],
  ["--requirepass", "secret"],
  ["--port", "6406"],
];

/** `bind` inserted at every flag-boundary position of every neutral flag subset. */
const withBindAnywhere = (bind: readonly string[]): readonly (readonly string[])[] =>
  subsets(NEUTRAL_FLAGS).flatMap((flags) =>
    Array.from({ length: flags.length + 1 }, (_, at) => [...flags.slice(0, at).flat(), ...bind, ...flags.slice(at).flat()]),
  );

describe("redisServerExposure", () => {
  it("binds loopback when every --bind address is loopback, wherever --bind sits", () => {
    for (const addresses of subsets([...LOOPBACK_V4, "::1", "-::1"]).filter((a) => a.length > 0))
      for (const args of withBindAnywhere(["--bind", ...addresses])) expect(redisServerExposure(args)).toEqual({ kind: "loopback" });
  });

  it("names the first network address in --bind, however many loopback ones surround it", () => {
    for (const network of NETWORK_V4)
      for (const loopbacks of subsets(LOOPBACK_V4))
        for (const args of withBindAnywhere(["--bind", ...loopbacks, network, "::1"])) {
          expect(redisServerExposure(args)).toEqual({ kind: "exposed", address: network });
        }
  });

  it("listens everywhere without --bind, unless --port 0 turns TCP off", () => {
    for (const flags of subsets(NEUTRAL_FLAGS.filter(([flag]) => flag !== "--port"))) {
      expect(redisServerExposure(flags.flat())).toEqual({ kind: "exposed", address: "all interfaces (no --bind)" });
      expect(redisServerExposure([...flags.flat(), "--port", "0"])).toEqual({ kind: "loopback" });
    }
  });

  it("cannot read a config file's bind address", () => {
    expect(redisServerExposure(["/etc/redis/redis.conf"]).kind).toBe("unreadable");
    expect(redisServerExposure(["--bind"]).kind).toBe("unreadable");
  });
});

describe("containerRunExposures", () => {
  it("reads every publish flag spelling", () => {
    expect(containerRunExposures(["--rm", "-p", "127.0.0.1::6379", "redis:7-alpine"])).toEqual([{ kind: "loopback" }]);
    expect(containerRunExposures(["--publish=6379:6379", "-p6380:6379", "--publish", "127.0.0.1:1:1", "-P"])).toEqual([
      { kind: "exposed", address: "all interfaces" },
      { kind: "exposed", address: "all interfaces" },
      { kind: "loopback" },
      { kind: "exposed", address: "all interfaces" },
    ]);
    expect(containerRunExposures(["-d", "--name", "x", "redis:7-alpine"])).toEqual([]);
    expect(containerRunExposures(["--publish-all", "redis"])).toEqual([{ kind: "exposed", address: "all interfaces" }]);
    expect(containerRunExposures(["redis", "-p"])).toEqual([{ kind: "unreadable", reason: "-p with no spec" }]);
  });
});

describe("scanArtifact", () => {
  it("flags the compose file #69 found, and passes its loopback replacement", () => {
    const exposedCompose = [
      "services:",
      "  redis:",
      "    image: redis:7-alpine",
      "    ports:",
      '      - "6379:6379"',
      "  ollama:",
      "    ports:",
      "      - target: 11434",
      "        published: 11434",
    ].join("\n");
    expect(scanArtifact("infra/compose.yaml", exposedCompose).map((f) => [f.line, f.subject])).toEqual([
      [2, "compose service redis"],
      [6, "compose service ollama"],
    ]);
    const loopbackCompose = exposedCompose.replace('"6379:6379"', '"127.0.0.1:6379:6379"').replace("published: 11434", "published: 11434\n        host_ip: 127.0.0.1");
    expect(scanArtifact("infra/compose.yaml", loopbackCompose)).toEqual([]);
  });

  it("flags the smoke script's all-interfaces publish and passes the loopback one", () => {
    const before = '  podman run --rm -d --name fugue-hitl-redis -p "${REDIS_PORT}:6379" redis:7-alpine >/dev/null';
    expect(scanArtifact("examples/hitl-smoke/run.sh", before)).toEqual([
      { file: "examples/hitl-smoke/run.sh", line: 1, subject: "podman run", exposure: { kind: "exposed", address: "all interfaces" } },
    ]);
    expect(scanArtifact("examples/hitl-smoke/run.sh", before.replace('-p "', '-p "127.0.0.1:'))).toEqual([]);
    expect(scanArtifact("scripts/test-redis.sh", "created_id=$(podman run --rm -d -p 127.0.0.1::6379 redis:7-alpine)")).toEqual([]);
  });

  it("flags a bare redis-server in a markdown code fence, at the command's first line", () => {
    const doc = ["# Run it", "", "redis-server --daemonize yes is the old way.", "", "```bash", "# Start Redis", "redis-server \\", "  --daemonize yes", "```", "", "redis-server --daemonize yes, after the fence, is prose again."].join("\n");
    expect(scanArtifact("README.md", doc)).toEqual([
      { file: "README.md", line: 7, subject: "redis-server", exposure: { kind: "exposed", address: "all interfaces (no --bind)" } },
    ]);
    expect(scanArtifact("README.md", doc.replace("redis-server \\", "redis-server --bind 127.0.0.1 \\"))).toEqual([]);
  });

  it("reads redis-server only as the command word, past sudo and env assignments", () => {
    const workflow = [
      "        run: |",
      "          sudo apt-get install --yes redis-server",
      "          sudo systemctl stop redis-server 2>/dev/null || true",
      "          FOO=1 nohup redis-server --port 6389 &",
    ].join("\n");
    expect(scanArtifact(".github/workflows/verify.yml", workflow).map((f) => [f.line, f.subject])).toEqual([[4, "redis-server"]]);
  });

  it("names the file, line and fix in its report", () => {
    const [finding] = scanArtifact("x.sh", "docker run -p 6379:6379 redis");
    expect(finding).toBeDefined();
    if (finding === undefined) return;
    expect(describeFinding(finding)).toBe("x.sh:1: docker run listens on all interfaces; bind it to 127.0.0.1");
  });
});

describe("scanArtifact reads every spelling it claims to", () => {
  it("reads `docker container run` and `~~~` fences", () => {
    expect(scanArtifact("x.sh", "docker container run -p 6379:6379 redis").map((f) => f.subject)).toEqual(["docker run"]);
    const tilde = ["~~~sh", "redis-server --daemonize yes", "~~~", "redis-server --daemonize yes"].join("\n");
    expect(scanArtifact("x.md", tilde).map((f) => f.line)).toEqual([2]);
  });

  it("cannot read a non-string host_ip or a --bind with no address before the next flag", () => {
    const compose = ["services:", "  redis:", "    ports:", "      - target: 6379", "        host_ip: 123"].join("\n");
    expect(scanArtifact("c.yaml", compose)).toEqual([
      { file: "c.yaml", line: 2, subject: "compose service redis", exposure: { kind: "unreadable", reason: "a non-string host_ip" } },
    ]);
    expect(scanArtifact("x.sh", "redis-server --bind --daemonize yes").map((f) => f.exposure)).toEqual([
      { kind: "unreadable", reason: "--bind with no address" },
    ]);
  });

  it("locates a service by its exact key, quoted or with regex metacharacters", () => {
    const compose = [
      "services:",
      "  redisXcache:",
      "    image: redis",
      "  redis.cache:",
      "    ports: ['6379:6379']",
      '  "quoted":',
      "    ports: ['6380:6379']",
    ].join("\n");
    expect(scanArtifact("c.yaml", compose).map((f) => [f.line, f.subject])).toEqual([
      [4, "compose service redis.cache"],
      [6, "compose service quoted"],
    ]);
  });

  it("finds a command behind a YAML key, a list marker, a shell keyword, a subshell or docker global options", () => {
    for (const command of [
      "      - run: docker run -p 6379:6379 redis",
      "then redis-server --port 6379",
      "do podman run -p 6379:6379 redis",
      "if ! docker -H tcp://10.0.0.1:2375 run -p 6379:6379 redis; then",
      "( cd x && podman --remote run --publish 6379:6379 redis )",
      "timeout 30 docker run -p 6379:6379 redis",
      "timeout -k 5 30s redis-server --port 6379",
      'bash -c "docker run -p 6379:6379 redis"',
      "sh -c 'redis-server --daemonize yes'",
    ]) {
      expect([command, scanArtifact("x.yml", command).map((f) => f.exposure.kind)]).toEqual([command, ["exposed"]]);
    }
    for (const notARun of ["docker compose up -d", "docker --debug ps -a", "podman -l info", "docker exec web run -p 8080:80"]) {
      expect(scanArtifact("x.sh", notARun)).toEqual([]);
    }
  });

  it("reads every document of a multi-document compose file", () => {
    const compose = ["---", "services:", "  a:", "    ports: ['127.0.0.1:1:1']", "---", "services:", "  b:", "    ports: ['6379:6379']"].join("\n");
    expect(scanArtifact("c.yaml", compose).map((f) => [f.line, f.subject])).toEqual([[7, "compose service b"]]);
  });

  it("reports a compose file it cannot read instead of skipping it", () => {
    const broken = ["services:", "  redis:", "    ports: [6379:6379", "  bad: : :"].join("\n");
    expect(scanArtifact("c.yaml", broken)).toEqual([
      { file: "c.yaml", line: 1, subject: "compose file", exposure: { kind: "unreadable", reason: "its YAML does not parse" } },
    ]);
    expect(scanArtifact("c.yaml", "services: [redis]").map((f) => f.exposure)).toEqual([
      { kind: "unreadable", reason: "services is not a map" },
    ]);
    expect(scanArtifact("c.yaml", ["services:", "  redis:", "    ports: '6379:6379'"].join("\n")).map((f) => f.exposure)).toEqual([
      { kind: "unreadable", reason: "ports is not a list" },
    ]);
    expect(scanArtifact("c.yaml", '{"services": {"redis": {"ports": ["6379:6379"]}').map((f) => f.exposure)).toEqual([
      { kind: "unreadable", reason: "its YAML does not parse" },
    ]);
    expect(scanArtifact("w.yml", "on: [push]\njobs: {")).toEqual([]);
  });
});

describe("runCli", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A git repository holding `files`, tracked. */
  const repoWith = (files: Readonly<Record<string, string>>): string => {
    const dir = mkdtempSync(join(tmpdir(), "fugue-exposure-"));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    for (const args of [["init", "-q"], ["add", "."]]) {
      const git = Bun.spawnSync(["git", ...args], { cwd: dir });
      if (git.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
    }
    return dir;
  };

  const run = (root: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runCli(root, { out: (l) => out.push(l), err: (l) => err.push(l) });
    return { code, out, err };
  };

  it("exits 1 and names each finding when a tracked artifact exposes a service", () => {
    const root = repoWith({ "compose.yaml": "services:\n  redis:\n    ports: ['6379:6379']\n", "notes.txt": "redis-server" });
    expect(run(root)).toEqual({
      code: 1,
      out: [],
      err: ["compose.yaml:2: compose service redis listens on all interfaces; bind it to 127.0.0.1"],
    });
  });

  it("exits 0 when every tracked artifact binds loopback, and skips historical records", () => {
    const root = repoWith({ "run.sh": "podman run -p 127.0.0.1::6379 redis\n", "CHANGELOG.md": "```\nredis-server\n```\n" });
    const result = run(root);
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out[0]).toStartWith("check-service-exposure: 1 artifacts read;");
  });

  it("exits 2 when a tracked file is missing from the working tree", () => {
    const root = repoWith({ "run.sh": "podman run -p 127.0.0.1::6379 redis\n" });
    rmSync(join(root, "run.sh"));
    expect(run(root)).toEqual({ code: 2, out: [], err: ["check-service-exposure: cannot read tracked file run.sh (ENOENT)"] });
  });

  it("exits 2 when the tracked files cannot be listed", () => {
    const dir = mkdtempSync(join(tmpdir(), "fugue-exposure-nogit-"));
    dirs.push(dir);
    const result = run(dir);
    expect(result.code).toBe(2);
    expect(result.err[0]).toStartWith("check-service-exposure: git ls-files failed:");
  });
});

describe("isLoopbackAddress and the host's REDIS_URL posture agree on numeric loopback", () => {
  // Two predicates, one per input grammar: bind addresses here, URL hostnames
  // in the host (`redis-credential-posture.ts`). Over one table of numeric
  // addresses they must answer alike; only the URL grammar adds `localhost`.
  it("classifies every address in the table the same way", () => {
    for (const address of [...LOOPBACK_V4, ...NETWORK_V4, "::1", "fd00::1", "2001:db8::7"]) {
      const urlHost = address.includes(":") ? `[${address}]` : address;
      const hostSaysLocal = redisCredentialPosture(`redis://${urlHost}:6379`).kind === "local";
      expect([address, isLoopbackAddress(address)]).toEqual([address, hostSaysLocal]);
    }
    expect(isLoopbackAddress("localhost")).toBe(false);
    expect(redisCredentialPosture("redis://localhost:6379").kind).toBe("local");
  });
});

describe("isScannedArtifact", () => {
  it("reads scripts, docs and YAML, and leaves the historical records alone", () => {
    for (const file of ["infra/compose.yaml", "examples/hitl-smoke/run.sh", "README.md", ".github/workflows/verify.yml", "docs/runbooks/x.md"]) {
      expect(isScannedArtifact(file)).toBe(true);
    }
    for (const file of ["docs/adr/0001-x.md", "docs/plans/p.md", "docs/spikes/s.md", "docs/reviews/r.md", ".claude/plans/x.md", "packages/framework/CHANGELOG.md", "src/x.ts"]) {
      expect(isScannedArtifact(file)).toBe(false);
    }
  });
});
