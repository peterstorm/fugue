# @fuguejs/document-source

The provider-neutral **document-source capability port**. Defines the
`DocumentSource` capability (registry key `documents`), the `FileRef` addressing
ADT, `FileMeta`, the test fake, and the shared `unsupportedRefError`. Backend
adapters depend on this package and implement `DocumentSource` for one store.

- **AI/usage guide:** [`docs/llm-document-source.md`](./docs/llm-document-source.md)
- **Design:** [`docs/adr/0052-document-source-capability.md`](../../docs/adr/0052-document-source-capability.md)
- **Adapters:** [`@fuguejs/fs`](../adapter-fs) (local disk), [`@fuguejs/ms-graph`](../adapter-ms-graph) (SharePoint/OneDrive)

## The port

```ts
interface DocumentSource {
  getContent(ref: FileRef, opts?: { signal?: AbortSignal }): Promise<Result<Uint8Array, FrameworkError>>;
  getMetadata(ref: FileRef, opts?: { signal?: AbortSignal }): Promise<Result<FileMeta, FrameworkError>>;
}
```

Holds **only** content + metadata reads, by design. Provider-specific
operations (listing, revisions, upload, search) belong on a separate capability,
never on this port (see ADR-0052).

## `FileRef`

Discriminated union; illegal/half-specified refs are unrepresentable. New
backends add a variant additively.

```ts
type FileRef =
  | { kind: "sharePointPath"; siteHostname; sitePath; filePath }
  | { kind: "driveItem"; driveId; itemId }
  | { kind: "shareUrl"; url }
  | { kind: "localPath"; path };
```

Constructors: `sharePointPathRef`, `driveItemRef`, `shareUrlRef`, `localPathRef`.
Key helper: `fileRefKey(ref)`.

## Exports

| Symbol | Purpose |
|---|---|
| `DocumentSource`, `FileRef`, `FileMeta`, `ReadOpts` | port types |
| `sharePointPathRef` / `driveItemRef` / `shareUrlRef` / `localPathRef` | ref constructors |
| `fileRefKey` | stable string key for a ref |
| `IsoUtcTimestamp` | branded canonical-ISO-8601-UTC timestamp type for `FileMeta.lastModified` |
| `isoUtcFromDate(d)` / `parseIsoUtc(value)` | mint/parse an `IsoUtcTimestamp` (parse normalises offsets to `…Z`, `Err`s on garbage) |
| `createCachedDocumentParser(parse, opts?)` | memoize an expensive bytes→value parse, keyed by file fingerprint (`eTag`, else `lastModified`+`sizeBytes`); LRU-bounded by `maxEntries` (default 128), with each caller's `AbortSignal` cancelling only its own wait |
| `unsupportedRefError(adapter, ref)` | fail-closed error adapters return for foreign variants |
| `createFakeDocumentSource(routes)`, `FakeDocRoute` | in-memory fake for node tests |

Importing this package (directly or via an adapter) augments
`CapabilityRegistry` so `requires: ["documents"]` is valid and `ctx.documents`
is typed.

The memo holds at most `maxEntries` (default 128) entries, evicting the least
recently used. Concurrent calls for the same fingerprint share one read+parse;
one caller's abort cancels only that caller's wait, and an already-aborted caller
returns `aborted` without touching the source.

## Why a separate package

Extracted from `@fuguejs/ms-graph` when the second adapter (`@fuguejs/fs`) arrived,
so both share one `FileRef` type and one registry augmentation — per
"extract on second implementation" (ADR-0052). The runtime ref↔adapter guard
(each adapter fails closed on variants it doesn't implement) is load-bearing now
that two adapters share the union.
