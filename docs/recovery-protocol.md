# Recovery protocol

Cairn recovers a killed engine. It does not promise exactly-once execution of arbitrary programs.

What is guaranteed:

- A journal record that `append` has resolved is on disk and checksummed, or the tail is torn and discarded.
- A task with a durable `TaskCompleted` is not run again.
- A task is never marked complete only because files changed.
- A dirty attempt is not retried unless the task's policy is `restore_and_retry` or an operator asks for that.
- Replay of a damaged middle record stops the run and leaves the bytes in place.

What is not guaranteed:

- Exactly-once side effects. A process can run, change nothing inside its write scope, and die before `ProcessExited`. Recovery may run it again. Effects outside the write scope, and outside the working tree entirely, are invisible.
- That a witness proves every earlier write was fsynced. The witness is an application commit marker, not a disk barrier the engine inserts into the task.
- Power-loss durability beyond `fsync`. Tests do not purge the disk cache.

## Durable order

For each attempt:

1. Hash the write scope. Append `TaskIntent` with that hash. `fsync` before spawn.
2. Spawn, `SIGSTOP`, append `ProcessStarted` with the pid, `fsync`, `SIGCONT`.
3. Reap the child. Append `ProcessExited`. `fsync` before snapshotting.
4. Write the scope snapshot and append `SnapshotSealed`.
5. Append `TaskCompleted` or `TaskFailed`. Only `TaskCompleted` completes the attempt.

A crash is classified from records that survived the checksum chain, plus a fresh hash of the same write scope.

## Classification

| What survived | Scope vs pre-hash | Result |
| --- | --- | --- |
| `TaskCompleted` | anything | Already done. Do not run again. |
| `ProcessExited` code 0, no signal | current tree is the post-state | Seal a snapshot if needed and append `TaskCompleted` with `recovered: true`. Do not run again. This is bookkeeping, not a second execution. |
| No successful exit, scope unchanged, no `ProcessStarted` | unchanged | `not_applied` / `resume`. Spawn the same attempt. |
| No successful exit, scope unchanged, `ProcessStarted` present | unchanged | `not_applied` / `retry_new_attempt`. The pid is dead or was an orphan that recovery killed. A new attempt may run because no scoped writes are visible. |
| No successful exit, scope changed, valid witness, policy `accept_witness` | changed | `witness_committed`. Seal the current scope and complete without rerunning. |
| No successful exit, scope changed, some declared outputs exist or the witness is malformed | changed | `partial`. Block. |
| No successful exit, scope changed, otherwise | changed | `uncertain`. Block. |
| Policy `restore_and_retry` and retries remain | changed | Restore the pre-hash snapshot, then start a new attempt. The decision is journaled before the restore. |
| Observed non-zero exit or signal, scope unchanged | unchanged | `TaskFailed`. Retry only while `retries` remain. |
| Observed failure, scope changed | changed | Block, unless `restore_and_retry` still has retries. |

The default reconciliation policy is `block`.

## The hard case

A task writes its files and the process exits 0, but the engine is killed before `ProcessExited` is appended.

The journal then has `TaskIntent` and usually `ProcessStarted`, and no exit. The write scope does not match the pre-hash. There is no proof the process finished rather than dying between writes. Cairn records `uncertain` (or `partial` if declared outputs are incomplete, or if a witness file exists but does not match) and blocks the attempt.

It does not mark the task complete. It does not run it again. The files stay as they were. An operator can later:

- `cairn accept-current` — journal `operator_accepted` and complete from the current tree without rerunning
- `cairn restore-and-retry` — journal the decision, restore the pre-execution snapshot, and start a new attempt

If `ProcessExited` with code 0 made it to disk and `TaskCompleted` did not, that is a different and easier case. The exit was observed. Recovery hashes the scope, seals it, and completes with `recovered: true`. The process is not started again.

## Witnesses

A task may set `reconciliation` to `accept_witness` and `witness.path`. The script must, as its last step, atomically rename a JSON file into that path:

```json
{ "taskId": "commit", "attempt": 1, "preHash": "<hash from CAIRN_PRE_HASH>", "status": "committed" }
```

On recovery, a witness counts only when the policy asked for it and the task id, attempt, and pre-hash match. A witness is not accepted for the default `block` policy. A malformed witness is classified as `partial`.

The engine does not fsync the task's own writes. A witness that was renamed but whose earlier writes are still in the page cache can still be lost on power failure. Cairn documents that limit instead of calling the witness exactly-once.

## Orphans

`SIGKILL` of the engine does not kill a detached child. If `ProcessStarted` has a pid that is still alive, recovery `SIGKILL`s the process group, appends `ProcessExited` with `orphan: true`, and then classifies from the scope hash. A live orphan is not success. The child is `SIGSTOP`ed until the start record is durable, so a crash in that window leaves a stopped process that has not run the script.

A crash in the tiny gap after `SIGCONT` and before any write is the unchanged-scope case and may run a new attempt.

## Parallel tasks

Two tasks may run together only when their write prefixes do not overlap. Recovery hashes each scope separately, so one task's files are not attributed to the other. A completed sibling is not rerun if the other sibling was still in progress at the crash.

## Journal damage

| Failure | Engine behavior |
| --- | --- |
| Last record truncated or checksum-bad and nothing follows it | Truncate to the previous valid record and continue |
| Checksum, canonical-form, schema, or hash-chain break with later bytes | Status `damaged`. Do not append. Do not rerun tasks. The bad suffix stays on disk |

`fsync` makes the successful append durable across process death. A kill during `write` is what the torn-tail rule is for. The crash harness uses `SIGKILL` for the logical windows between records, and a separate test truncates the file to simulate a torn last record.

## Idempotence

- Blob writes are addressed by content. Writing the same bytes twice stores one file.
- Restore checks the snapshot hash and can be repeated.
- A recovery decision is appended once. A second start sees it and does not classify the attempt again.
- `resume` on an already completed run does not create another run and does not execute completed tasks.
