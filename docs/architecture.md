# Architecture

Cairn executes a JSON workflow against a working tree. The engine is a single Node process. The UI is a client of a loopback HTTP API and is not required to run or recover a workflow.

```mermaid
flowchart LR
  cli[CLI] --> engine[Engine]
  ui[React UI] --> api[Loopback API]
  api --> journal[Journal]
  engine --> journal
  engine --> snaps[Snapshot store]
  engine --> procs[Child processes]
  procs --> tree[Working tree]
  snaps --> tree
```

## Packages

| Package | Role |
| --- | --- |
| `@cairn/protocol` | Zod schemas for workflows and journal events, canonical JSON, write-scope overlap |
| `@cairn/journal` | Append-only file, SHA-256 chain, fsync, torn-tail truncation |
| `@cairn/snapshot` | Content-addressed blobs and scope manifests |
| `@cairn/engine` | DAG scheduling, process groups, recovery, CLI, HTTP |
| `@cairn/ui` | One status screen |

Workflow files are validated at the boundary. The parsed workflow is copied into `RunStarted`, so recovery does not depend on the original file staying unchanged.

## State directory

```text
state/
  objects/sha256/ab/<rest>     blob bytes, named by their SHA-256
  objects/tmp/                 unfinished blob writes, deleted on startup
  runs/<runId>/journal/log     the only execution history
  runs/<runId>/engine.lock     pid lock, ignored by recovery
```

Nothing besides the journal and the object store is required to classify a run. The lock only stops two engines from appending at once. A lock whose pid is dead is removed on the next start.

## Journal

Each record is:

1. 4-byte big-endian payload length
2. canonical JSON `{ seq, prev, event }`
3. raw SHA-256 of those JSON bytes

`prev` is the previous record's checksum, or 64 zeroes for the first record. `seq` starts at 1 and increases by one. An append `fsync`s the file before the engine continues. Callers treat a resolved append as durable across process death.

On open:

- An incomplete final frame, or a final frame whose checksum does not match, is a torn tail. It is truncated back to the last valid record.
- A checksum, schema, or chain break with bytes after it is damage. The valid prefix is replayed, the suffix stays on disk, and the run halts as `journal_damaged`. History is not rewritten to hide the break.

## Snapshots

A snapshot manifest is canonical JSON:

```json
{ "prefixes": ["build"], "entries": [{ "path": "build/out.txt", "mode": 420, "hash": "<sha256>", "size": 12 }] }
```

The manifest is stored as a blob. Its hash is the snapshot id. File bytes are stored once per hash. A blob is written to `objects/tmp`, fsynced, then renamed into `sha256/`. A crash before the rename leaves a temp file that startup deletes. A renamed blob is complete. A manifest is only treated as a snapshot after a `SnapshotSealed` event.

`capture` hashes regular files under the task's write prefixes. Empty prefixes are read-only and hash to a stable empty manifest. `.git` and `.cairn` are skipped. Symlinks are rejected so a snapshot cannot follow a path out of the tree.

`restore` writes each file via a temp name and fsync, then deletes files that are inside the manifest's prefixes but not in the manifest.

## Scheduling

Tasks form a DAG. Overlapping write prefixes are rejected unless one task depends on the other, directly or through a chain. Read-only tasks overlap nothing. A batch is the ready tasks whose write scopes are pairwise disjoint, capped by `--concurrency` (default 4), chosen in task-id order.

Cross-task journal order is not a single global sequence the tests depend on. Each task's own order is fixed: intent, start, exit, snapshot, completion.

## Processes

Commands are argv vectors. There is no shell. The working directory stays inside the worktree. After spawn, the child is `SIGSTOP`ed until `ProcessStarted` is fsynced, then `SIGCONT`ed. That makes the pid durable before the script runs. Timeout and cancellation send `SIGKILL` to the process group.

`CAIRN_CRASH_AT` is stripped from the child environment so a crash hook cannot kill the task by accident. `CAIRN_TASK_ID`, `CAIRN_ATTEMPT`, `CAIRN_PRE_HASH`, and `CAIRN_WITNESS_PATH` are set for scripts that write a witness.

## Recovery

Startup replays the journal, drops a torn tail, and continues each task from the first missing durable step. The classifier is described in [recovery-protocol.md](recovery-protocol.md). Operator `accept-current` and `restore-and-retry` append a new decision and then use the same loop, so the choice is part of the history.

## HTTP

`cairn serve` listens on `127.0.0.1` only.

- `GET /api/health`
- `GET /api/runs`
- `GET /api/runs/:id`
- `GET /api/runs/:id/journal`
- `POST /api/runs/:id/restore` with `{ "hash" }`

The server reads the journal without truncating it. Only the engine open path truncates a torn tail.
