#!/usr/bin/env node
import { resolve } from "node:path"
import { existsSync } from "node:fs"
import { runWorkflow, type RunReport } from "./run.ts"
import { restoreSnapshot, startServer } from "./server.ts"

type Flags = Map<string, string | true>

function parseArgs(argv: string[]): { command: string; positionals: string[]; flags: Flags } {
  const flags: Flags = new Map()
  const positionals: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token) continue
    if (token.startsWith("--")) {
      const key = token.slice(2)
      const next = argv[index + 1]
      if (next === undefined || next.startsWith("--")) flags.set(key, true)
      else {
        flags.set(key, next)
        index += 1
      }
    } else positionals.push(token)
  }
  return { command: positionals[0] ?? "help", positionals: positionals.slice(1), flags }
}

function flag(flags: Flags, name: string): string | undefined {
  const value = flags.get(name)
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function required(flags: Flags, name: string): string {
  const value = flag(flags, name)
  if (!value) throw new Error(`--${name} is required`)
  return value
}

function exitCode(report: RunReport): number {
  if (report.status === "completed" || report.status === "idle") return 0
  if (report.status === "blocked") return 2
  if (report.status === "damaged") return 3
  return 4
}

function printReport(report: RunReport) {
  console.error(`cairn ${report.runId || "(none)"} ${report.status}`)
  if (report.damageReason) console.error(`  ${report.damageReason}`)
  for (const task of report.tasks) {
    const detail = [task.status, `attempt ${task.attempt}`, task.classification].filter(Boolean).join(" ")
    console.error(`  ${task.id} ${detail}`)
    if (task.reason) console.error(`    ${task.reason}`)
  }
  console.log(JSON.stringify(report))
}

function help() {
  console.error(`cairn — durable local workflow engine

  cairn run <workflow.json> --worktree <dir> --state <dir> [--resume] [--concurrency N]
  cairn recover --state <dir> [--worktree <dir>] [--workflow <file>]
  cairn restore <hash> --state <dir> --run <id>
  cairn accept-current --state <dir> --task <id> [--run <id>]
  cairn restore-and-retry --state <dir> --task <id> [--run <id>]
  cairn serve --state <dir> [--port 4737]

Exit codes: 0 completed, 2 blocked, 3 journal damaged, 4 failed.`)
}

async function main() {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2))
  if (command === "help" || flags.has("help")) {
    help()
    return
  }
  if (command === "serve") {
    const stateDir = required(flags, "state")
    const port = Number(flags.get("port") ?? 4737)
    const uiDir = resolve("apps/ui/dist")
    const server = await startServer({
      stateDir,
      port,
      uiDir: existsSync(uiDir) ? uiDir : undefined,
    })
    const address = server.address()
    const bound = typeof address === "object" && address ? address.port : port
    console.error(`cairn serve http://127.0.0.1:${bound}`)
    return
  }
  if (command === "restore") {
    const hash = positionals[0]
    if (!hash) throw new Error("restore requires a snapshot hash")
    await restoreSnapshot(required(flags, "state"), required(flags, "run"), hash)
    console.log(JSON.stringify({ ok: true, hash }))
    return
  }

  const stateDir = required(flags, "state")
  const decision =
    command === "accept-current"
      ? { taskId: required(flags, "task"), action: "accept_current" as const }
      : command === "restore-and-retry"
        ? { taskId: required(flags, "task"), action: "restore_and_retry" as const }
        : undefined
  const workflowPath = command === "run" ? positionals[0] : flag(flags, "workflow")
  if (command === "run" && !workflowPath) throw new Error("run requires a workflow file")
  const report = await runWorkflow({
    stateDir,
    worktree: flag(flags, "worktree"),
    workflowPath,
    runId: flag(flags, "run"),
    resume: command === "recover" || flags.has("resume") || Boolean(decision),
    concurrency: flag(flags, "concurrency") ? Number(flag(flags, "concurrency")) : undefined,
    decision,
  })
  printReport(report)
  process.exitCode = exitCode(report)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
