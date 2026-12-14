# Cairn

Cairn is a local workflow engine for real commands. It runs a DAG of child processes against a working tree and keeps an append-only journal plus content-addressed snapshots so a killed process can be recovered without guessing that a task succeeded.

There are no language models, network APIs, or cloud services. SQLite is not the execution log. The journal is the log.

Cairn does **not** provide exactly-once execution of arbitrary programs. Side effects outside the working tree are invisible. A task that changed files and then died before its exit was recorded is blocked, not marked complete, unless a durable successful exit or an opt-in witness says otherwise. The rules are in [docs/recovery-protocol.md](docs/recovery-protocol.md).

## Requirements

- Node.js 24 or newer (`node --version`)
- pnpm 11

This machine may have an older Node earlier on `PATH`. Homebrew's Node 24 is enough:

```bash
export PATH="/opt/homebrew/opt/node@24/bin:$PATH"
```

## Setup

```bash
pnpm install
pnpm test
pnpm typecheck
```

## Run a workflow

```bash
cp -R examples/fixture-repo /tmp/cairn-work
pnpm cairn run examples/workflows/build-and-test.json \
  --worktree /tmp/cairn-work \
  --state /tmp/cairn-state
```

Other examples:

- `examples/workflows/parallel-disjoint.json` — two writers with disjoint scopes
- `examples/workflows/witness-commit.json` — opt-in witness used when completion was not journaled

Recover an interrupted state directory:

```bash
pnpm cairn recover --state /tmp/cairn-state --worktree /tmp/cairn-work \
  --workflow examples/workflows/build-and-test.json
```

`recover` resumes the latest run. It does not start a second run, and it does not rerun a task that already completed.

If a task is blocked, the history stays blocked until an explicit decision:

```bash
pnpm cairn accept-current --state /tmp/cairn-state --task compile
pnpm cairn restore-and-retry --state /tmp/cairn-state --task compile
```

Restore a sealed snapshot (this rewrites the working tree):

```bash
pnpm cairn restore <hash> --state /tmp/cairn-state --run <runId>
```

## Observability UI

In one shell:

```bash
pnpm cairn serve --state /tmp/cairn-state
```

In another:

```bash
pnpm dev:ui
```

Open `http://127.0.0.1:5173`. The API is only bound to `127.0.0.1:4737`. The screen lists runs, task status, recovery class, the journal tail, and snapshot restore.

`pnpm --filter @cairn/ui build` writes `apps/ui/dist`. `cairn serve` will serve that build from the same port when the directory exists.

## Tests

```bash
pnpm test
```

The crash harness lives in `packages/engine/src/crash-harness.test.ts`. It SIGKILLs the CLI at journal points (`CAIRN_CRASH_AT=before:TaskIntent:compile:1` and the matching `after:` points), then resumes. A separate test chops the journal tail, and another flips a byte in a middle record. Process death does not simulate a torn disk write, because the kernel keeps file data after a kill; the truncation test covers that case.

## Layout

```text
packages/protocol   workflow and event schemas, canonical JSON
packages/journal    append-only checksum chain
packages/snapshot   content-addressed blobs and scope manifests
packages/engine     scheduler, processes, recovery, CLI, loopback API
apps/ui             React + Vite status screen
examples/           workflows and the dummy fixture repo
docs/               architecture and recovery protocol
```

## License

[MIT](LICENSE)
