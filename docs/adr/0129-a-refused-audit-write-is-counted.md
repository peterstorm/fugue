# ADR-0129: A refused audit write is counted

## Status
Accepted (2026-12-26). Amends [0102](0102-approval-is-recorded-with-its-decision-in-one-write-and-lends-no-authority.md).

## Context

An audit record is written after the thing it records has happened. A log that refuses the write must not undo an approval or a token exchange, so every writer catches the failure and carries on, leaving a line on stderr. ADR-0102 noted what was missing: nothing counted a lost record or raised an alert. An operator had to find one stderr line among many, with no fixed field to search for.

## Decision

- **All audit records of a host go through one channel** (`packages/host/src/audit-channel.ts`), which counts every write the log refuses. The human review writers and the capability broker share it. The parameter that carries it into human review has no default, so no caller can use an uncounted log by leaving it out.
- **The binaries write audit records with a log of their own** (`createJsonAuditLog`). The ordinary log goes through the console, which drops a line without a word when the disk is full or the pipe is closed, so nothing would ever be counted. The audit log writes the same lines to the same streams, and throws when a write fails or a record cannot be put into JSON. A full pipe is retried for about a second first, which holds up the process, so that a slow reader does not cost a record. The ordinary log keeps dropping lines: a full disk must not start failing requests.
- **`/health` shows the count** as `failedAuditWrites`, and answers `degraded` once it is above zero. It stays `200`: a restart would not bring the record back, and would clear the count. The status does not recover by itself, because the record stays missing.
- **Each refusal prints one JSON line to stderr** with `"event":"audit-write-failed"`. It goes to stderr because the log is what just failed. It carries the record's message, and leaves out its data fields. The message of a tenant audit record itself names the action, the tenant and, for a refusal, the detail. The writer's own fallback still runs. For human review it is a second stderr line with the whole record; it used to print the approver as `[object Object]` and now prints nested values as JSON.
- **The supervisor's tenant audit uses the same `event`**, for its log and for its Redis stream.

A separate metrics endpoint was not added: the host has no metrics library, and one number does not justify one.

## Consequences

- An alert can use the health answer or the log line. With several tenants, use the line: the supervisor's `/health` never shows a refused audit write, not even its own, and a worker's is not reachable from outside.
- The count is per process and starts at zero after a restart. It counts writes, not records: a writer that tries again counts twice.
- An embedder of `createHost` passes its audit log as `auditLogger`. One that drops records without throwing still goes unnoticed, and so does anything that happens to a line after it was written: a closed stdout, which Bun replaces with the null device, or a log collector that loses lines. The decision store and the run record stay the source of truth.
- `/health` needs no token, so anyone who can reach it can read the count. It says nothing about which record failed.
- A monitor that restarts a host on `degraded` would now also do so after a refused audit write. The documented probes look at the HTTP status only.
