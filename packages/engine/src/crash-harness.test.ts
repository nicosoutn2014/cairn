import { spawn } from "node:child_process"
import { cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { replayBuffer } from "@cairn/journal"
import { killGroup, pidAlive } from "./supervisor.ts"
import type { RunReport } from "./run.ts"

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url))
const fixture = fileURLToPath(new URL("../../../examples/fixture-repo/", import.meta.url))
const buildWorkflow = fileURLToPath(new URL("../../../examples/workflows/build-and-test.json", import.meta.url))
const parallelWorkflow = fileURLToPath(new URL("../../../examples/workflows/parallel-disjoint.json", import.meta.url))
const witnessWorkflow = fileURLToPath(new URL("../../../examples/workflows/witness-commit.json", import.meta.url))

type SpawnResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

function spawnCairn(args: string[], env: NodeJS.ProcessEnv): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk))
    child.on("error", reject)
    child.on("close", (code, signal) => {
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      })
    })
  })
}

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "cairn-crash-"))
  const worktree = join(root, "work")
  const stateDir = join(root, "state")
  await cp(fixture, worktree, { recursive: true })
  return { root, worktree, stateDir }
}

async function killLingering(stateDir: string) {
  const runs = join(stateDir, "runs")
  let names: string[] = []
  try {
    names = await readdir(runs)
  } catch {
    return
  }
  for (const name of names) {
    const bytes = await readFile(join(runs, name, "journal", "log")).catch(() => Buffer.alloc(0))
    const replay = replayBuffer(bytes)
    for (const record of replay.records) {
      if (record.event.type === "ProcessStarted" && pidAlive(record.event.pid)) killGroup(record.event.pid)
    }
  }
}

async function resume(stateDir: string, worktree: string, workflow: string, extra: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, ...extra }
  delete env.CAIRN_CRASH_AT
  delete env.CAIRN_HOLD
  delete env.WAIT_MARKER
  const result = await spawnCairn(
    ["run", workflow, "--worktree", worktree, "--state", stateDir, "--resume"],
    env,
  )
  if (!result.stdout.trim()) {
    throw new Error(`resume produced no report\n${result.stderr}`)
  }
  return { result, report: JSON.parse(result.stdout) as RunReport }
}

async function crashThenResume(options: {
  workflow: string
  crashAt?: string
  hold?: boolean
  extraEnv?: NodeJS.ProcessEnv
}) {
  const { worktree, stateDir, root } = await workspace()
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, ...options.extraEnv }
    if (options.crashAt) env.CAIRN_CRASH_AT = options.crashAt
    if (options.hold) env.CAIRN_HOLD = "1"
    const first = await spawnCairn(
      ["run", options.workflow, "--worktree", worktree, "--state", stateDir],
      env,
    )
    if (options.crashAt) expect(first.signal).toBe("SIGKILL")
    const resumed = await resume(stateDir, worktree, options.workflow)
    return { worktree, stateDir, root, first, ...resumed }
  } finally {
    await killLingering(stateDir)
  }
}

async function readCount(worktree: string, rel: string) {
  return readFile(join(worktree, rel), "utf8").catch(() => "")
}

describe("crash injection", () => {
  it("finishes after a crash before the run record", async () => {
    const { report, worktree } = await crashThenResume({ workflow: buildWorkflow, crashAt: "before:RunStarted" })
    expect(report.status).toBe("completed")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
    expect(await readCount(worktree, "build/out.txt")).toBe("built hello\n")
  })

  it("does not rerun a task whose completion record is already durable", async () => {
    const { report, worktree } = await crashThenResume({
      workflow: buildWorkflow,
      crashAt: "after:TaskCompleted:compile:1",
    })
    expect(report.status).toBe("completed")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
    expect(report.tasks.find((task) => task.id === "compile")?.status).toBe("completed")
  })

  it("resumes an intent that never spawned", async () => {
    const { report, worktree } = await crashThenResume({
      workflow: buildWorkflow,
      crashAt: "after:TaskIntent:compile:1",
    })
    expect(report.status).toBe("completed")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
  })

  it("kills an orphan that had not written and then runs the attempt", async () => {
    const { report, worktree } = await crashThenResume({
      workflow: buildWorkflow,
      crashAt: "after:ProcessStarted:compile:1",
      hold: true,
    })
    expect(report.status).toBe("completed")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
  })

  it("blocks when files changed but exit was not journaled", async () => {
    const { report, worktree } = await crashThenResume({
      workflow: buildWorkflow,
      crashAt: "before:ProcessExited:compile:1",
    })
    expect(report.status).toBe("blocked")
    expect(report.tasks.find((task) => task.id === "compile")).toMatchObject({
      status: "blocked",
      classification: "uncertain",
    })
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
    expect(await readCount(worktree, "build/out.txt")).toBe("built hello\n")
    expect(report.tasks.find((task) => task.id === "test")?.status).not.toBe("completed")
  })

  it("completes without rerunning when exit 0 was durable", async () => {
    const { report, worktree } = await crashThenResume({
      workflow: buildWorkflow,
      crashAt: "after:ProcessExited:compile:1",
    })
    expect(report.status).toBe("completed")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
    const compile = report.tasks.find((task) => task.id === "compile")
    expect(compile?.status).toBe("completed")
    expect(compile?.classification).toBe("effects_observed")
  })

  it("accepts a witness when completion was not journaled", async () => {
    const { report, worktree } = await crashThenResume({
      workflow: witnessWorkflow,
      crashAt: "before:ProcessExited:commit:1",
    })
    expect(report.status).toBe("completed")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
    expect(report.tasks[0]).toMatchObject({ status: "completed", classification: "witness_committed" })
  })

  it("marks a partial write and does not repeat it", async () => {
    const { worktree, stateDir } = await workspace()
    const workflow = join(worktree, "partial.json")
    await writeFile(
      workflow,
      JSON.stringify({
        id: "partial",
        tasks: [
          {
            id: "partial",
            argv: ["node", "scripts/partial.mjs"],
            writes: ["out"],
            outputs: ["out/a.txt", "out/b.txt"],
          },
        ],
      }),
    )
    const first = await spawnCairn(
      ["run", workflow, "--worktree", worktree, "--state", stateDir],
      { ...process.env, CAIRN_CRASH_AT: "before:ProcessExited:partial:1" },
    )
    expect(first.signal).toBe("SIGKILL")
    const { report } = await resume(stateDir, worktree, workflow)
    expect(report.status).toBe("blocked")
    expect(report.tasks[0]?.classification).toBe("partial")
    expect(await readCount(worktree, "out/count.txt")).toBe("1")
    expect(await readCount(worktree, "out/a.txt")).toBe("a\n")
    expect(await readCount(worktree, "out/b.txt")).toBe("")
    await killLingering(stateDir)
  })

  it("keeps disjoint parallel output intact and does not rerun a finished sibling", async () => {
    const marker = join(tmpdir(), `cairn-marker-${process.pid}-${Date.now()}`)
    const { report, worktree } = await crashThenResume({
      workflow: parallelWorkflow,
      crashAt: "after:TaskCompleted:write-a:1",
      hold: true,
      extraEnv: { MARKER: marker, WAIT_MARKER: marker },
    })
    expect(report.status).toBe("completed")
    expect(await readCount(worktree, "a/out.txt")).toBe("a\n")
    expect(await readCount(worktree, "b/out.txt")).toBe("b\n")
    expect(await readCount(worktree, "a/count.txt")).toBe("1")
    expect(await readCount(worktree, "b/count.txt")).toBe("1")
  })

  it("drops a torn journal tail and still reaches the final tree", async () => {
    const { worktree, stateDir } = await workspace()
    const done = await spawnCairn(
      ["run", buildWorkflow, "--worktree", worktree, "--state", stateDir],
      process.env,
    )
    expect(done.code).toBe(0)
    const runs = await readdir(join(stateDir, "runs"))
    const log = join(stateDir, "runs", runs[0] ?? "", "journal", "log")
    const bytes = await readFile(log)
    const { writeFile } = await import("node:fs/promises")
    await writeFile(log, bytes.subarray(0, bytes.length - 8))
    const { report } = await resume(stateDir, worktree, buildWorkflow)
    expect(report.status).toBe("completed")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
    expect(await readCount(worktree, "build/test-result.txt")).toBe("pass\n")
  })

  it("halts on a corrupt middle record without rerunning", async () => {
    const { worktree, stateDir } = await workspace()
    const done = await spawnCairn(
      ["run", buildWorkflow, "--worktree", worktree, "--state", stateDir],
      process.env,
    )
    expect(done.code).toBe(0)
    const runs = await readdir(join(stateDir, "runs"))
    const log = join(stateDir, "runs", runs[0] ?? "", "journal", "log")
    const bytes = Buffer.from(await readFile(log))
    const length = bytes.readUInt32BE(0)
    bytes[4 + length + 32 + 12] ^= 0xff
    const { writeFile } = await import("node:fs/promises")
    await writeFile(log, bytes)
    const { report } = await resume(stateDir, worktree, buildWorkflow)
    expect(report.status).toBe("damaged")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
  })

  it("seals a snapshot after a crash before the seal record", async () => {
    const { report, worktree } = await crashThenResume({
      workflow: buildWorkflow,
      crashAt: "before:SnapshotSealed:compile:1",
    })
    expect(report.status).toBe("completed")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
    expect(report.tasks.find((task) => task.id === "compile")?.classification).toBe("effects_observed")
  })

  it("does not repeat a clean failure whose failure record is durable", async () => {
    const { worktree, stateDir, root } = await workspace()
    const workflow = join(worktree, "fail.json")
    const marker = join(root, "marker.txt")
    await writeFile(
      workflow,
      JSON.stringify({
        id: "fail",
        tasks: [{ id: "flaky", argv: ["node", "scripts/fail.mjs"], writes: ["build"], retries: 0 }],
      }),
    )
    const first = await spawnCairn(
      ["run", workflow, "--worktree", worktree, "--state", stateDir],
      { ...process.env, CAIRN_CRASH_AT: "after:TaskFailed:flaky:1", MARKER: marker },
    )
    expect(first.signal).toBe("SIGKILL")
    const { report } = await resume(stateDir, worktree, workflow)
    expect(report.status).toBe("failed")
    expect(await readFile(marker, "utf8")).toBe("1")
    await killLingering(stateDir)
  })

  it("records one recovery decision if the decision write itself is killed", async () => {
    const { worktree, stateDir } = await workspace()
    const crashed = await spawnCairn(
      ["run", buildWorkflow, "--worktree", worktree, "--state", stateDir],
      { ...process.env, CAIRN_CRASH_AT: "before:ProcessExited:compile:1" },
    )
    expect(crashed.signal).toBe("SIGKILL")
    const duringDecision = await spawnCairn(
      ["run", buildWorkflow, "--worktree", worktree, "--state", stateDir, "--resume"],
      { ...process.env, CAIRN_CRASH_AT: "after:RecoveryDecision:compile:1" },
    )
    expect(duringDecision.signal).toBe("SIGKILL")
    const { report } = await resume(stateDir, worktree, buildWorkflow)
    expect(report.status).toBe("blocked")
    expect(report.tasks.find((task) => task.id === "compile")?.classification).toBe("uncertain")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
    await killLingering(stateDir)
  })

  it("cleans an interrupted snapshot and still completes", async () => {
    const { report, worktree, stateDir } = await crashThenResume({
      workflow: buildWorkflow,
      crashAt: "during:Snapshot",
    })
    expect(report.status).toBe("completed")
    expect(await readCount(worktree, "build/count.txt")).toBe("1")
    const tmp = await readdir(join(stateDir, "objects", "tmp")).catch(() => [])
    expect(tmp).toEqual([])
  })
})
