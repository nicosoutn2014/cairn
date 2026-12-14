import { randomBytes } from "node:crypto"
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { realpathSync, statSync } from "node:fs"
import { Journal, replayBuffer } from "@cairn/journal"
import type { JournalEvent, Task, Workflow } from "@cairn/protocol"
import { parseWorkflow } from "@cairn/protocol"
import { SnapshotStore } from "@cairn/snapshot"
import { classifyUnobserved } from "./classify.ts"
import { crashPoint } from "./crash.ts"
import { countOutputs, readWitness } from "./evidence.ts"
import { fold } from "./model.ts"
import type { Attempt, RunModel } from "./model.ts"
import { selectBatch, validateWorkflow } from "./scheduler.ts"
import { stepFor } from "./step.ts"
import { killGroup, pidAlive, runProcess } from "./supervisor.ts"

export type TaskReport = {
  id: string
  status: "pending" | "running" | "completed" | "failed" | "blocked"
  attempt: number
  classification?: string
  reason?: string
  preHash?: string
  postHash?: string
}

export type RunReport = {
  runId: string
  status: "completed" | "blocked" | "failed" | "damaged" | "idle"
  tasks: TaskReport[]
  damageReason?: string
}

export type RunOptions = {
  stateDir: string
  worktree?: string
  workflowPath?: string
  runId?: string
  resume?: boolean
  concurrency?: number
  signal?: AbortSignal
  extraEnv?: NodeJS.ProcessEnv
  decision?: { taskId: string; action: "accept_current" | "restore_and_retry" }
}

const DEFAULT_CONCURRENCY = 4

function now(): string {
  return new Date().toISOString()
}

export function journalFile(stateDir: string, runId: string): string {
  return join(stateDir, "runs", runId, "journal", "log")
}

export function objectsDir(stateDir: string): string {
  return join(stateDir, "objects")
}

export function stateExclude(worktree: string, stateDir: string): string[] {
  const rel = relative(resolve(worktree), resolve(stateDir))
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return []
  return [rel.split(sep).join("/")]
}

export function resolveCwd(worktree: string, cwd?: string): string {
  const root = realpathSync(worktree)
  const target = resolve(root, cwd ?? ".")
  const parentReal = realpathSync(dirname(target))
  const full = join(parentReal, basename(target))
  if (full !== root && !full.startsWith(root + sep)) throw new Error(`cwd escapes the worktree: ${cwd ?? "."}`)
  if (!statSync(full).isDirectory()) throw new Error(`cwd is not a directory: ${cwd ?? "."}`)
  return full
}

function acquireLock(runDirectory: string): () => void {
  const lockPath = join(runDirectory, "engine.lock")
  if (existsSync(lockPath)) {
    const owner = Number(readFileSync(lockPath, "utf8"))
    if (owner && pidAlive(owner)) throw new Error(`run is already active in pid ${owner}`)
    unlinkSync(lockPath)
  }
  writeFileSync(lockPath, String(process.pid))
  let released = false
  const release = () => {
    if (released) return
    released = true
    try {
      if (existsSync(lockPath) && readFileSync(lockPath, "utf8").trim() === String(process.pid)) unlinkSync(lockPath)
    } catch {
      // The lock is advisory.
    }
  }
  process.on("exit", release)
  return release
}

async function listRunIds(stateDir: string): Promise<string[]> {
  const dir = join(stateDir, "runs")
  if (!existsSync(dir)) return []
  const entries = await readdir(dir, { withFileTypes: true })
  const ranked = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => ({ id: entry.name, mtime: (await stat(join(dir, entry.name))).mtimeMs })),
  )
  ranked.sort((a, b) => a.mtime - b.mtime)
  return ranked.map((entry) => entry.id)
}

function attemptOf(model: RunModel, taskId: string, attempt: number): Attempt {
  const found = model.attempts.get(taskId)?.find((item) => item.attempt === attempt)
  if (!found?.intent) throw new Error(`missing attempt ${taskId}#${attempt}`)
  return found
}

export async function runWorkflow(options: RunOptions): Promise<RunReport> {
  const stateDir = resolve(options.stateDir)
  await mkdir(stateDir, { recursive: true })
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
  let runId = options.runId
  if (!runId) {
    const ids = await listRunIds(stateDir)
    const latest = ids.at(-1)
    if (latest && (options.resume || (await peekSettled(stateDir, latest)) === false)) runId = latest
  }
  if (!runId) {
    if (!options.workflowPath || !options.worktree) return { runId: "", status: "idle", tasks: [] }
    runId = `run_${randomBytes(8).toString("hex")}`
  }

  const directory = join(stateDir, "runs", runId)
  await mkdir(join(directory, "journal"), { recursive: true })
  const release = acquireLock(directory)
  const store = new SnapshotStore(objectsDir(stateDir))
  await store.cleanupTmp()
  const journal = await Journal.open(journalFile(stateDir, runId))
  try {
    if (journal.damaged) {
      return {
        runId,
        status: "damaged",
        tasks: [],
        damageReason: journal.damageReason ?? "journal damaged",
      }
    }

    const intentAtStartup = new Set<string>()
    const exitAtStartup = new Set<string>()
    for (const record of journal.records) {
      if (record.event.type === "TaskIntent") intentAtStartup.add(`${record.event.taskId}:${record.event.attempt}`)
      if (record.event.type === "ProcessExited") exitAtStartup.add(`${record.event.taskId}:${record.event.attempt}`)
    }

    let model = fold(journal.records, false)
    let workflow: Workflow
    let worktree: string
    if (model.started) {
      workflow = model.started.workflow
      if (options.worktree) {
        const requested = await realpath(options.worktree)
        if (requested !== model.started.worktree) {
          throw new Error(`worktree ${requested} does not match the journal (${model.started.worktree})`)
        }
      }
      worktree = model.started.worktree
    } else {
      if (!options.workflowPath || !options.worktree) {
        throw new Error("workflow and worktree are required to start a run")
      }
      workflow = parseWorkflow(JSON.parse(await readFile(options.workflowPath, "utf8")))
      validateWorkflow(workflow)
      worktree = await realpath(options.worktree)
      const exclude = stateExclude(worktree, stateDir)
      crashPoint("before:RunStarted")
      const tree = await store.capture(worktree, ["."], exclude)
      await journal.append({
        type: "RunStarted",
        runId,
        at: now(),
        workflow,
        worktree,
        treeSnapshot: tree.hash,
      })
      await journal.append({
        type: "SnapshotSealed",
        runId,
        at: now(),
        taskId: null,
        attempt: null,
        hash: tree.hash,
        kind: "initial",
      })
      crashPoint("after:RunStarted")
      model = fold(journal.records, false)
    }
    validateWorkflow(workflow)
    const exclude = stateExclude(worktree, stateDir)

    const current = (): RunModel => fold(journal.records, journal.damaged, journal.damageReason)

    const append = async (event: JournalEvent) => {
      await journal.append(event)
    }

    if (options.decision) {
      const latest = current().attempts.get(options.decision.taskId)?.at(-1)
      if (!latest?.intent) throw new Error(`task ${options.decision.taskId} has no attempt to reconcile`)
      if (latest.completed) throw new Error(`task ${options.decision.taskId} is already completed`)
      const scope = await store.capture(worktree, latest.intent.writes, exclude)
      const previous = latest.decisions.at(-1)
      await append({
        type: "RecoveryDecision",
        runId,
        at: now(),
        taskId: options.decision.taskId,
        attempt: latest.attempt,
        classification: options.decision.action === "accept_current" ? "operator_accepted" : (previous?.classification ?? "uncertain"),
        action: options.decision.action,
        preHash: latest.intent.preHash,
        observedHash: scope.hash,
        reason:
          options.decision.action === "accept_current"
            ? "Operator accepted the current worktree. The task is not run again."
            : "Operator requested a restore of the pre-execution snapshot and a new attempt.",
      })
    }

    const writeIntent = async (task: Task, attempt: number, restoreHash?: string) => {
      if (restoreHash) {
        const scope = await store.capture(worktree, task.writes, exclude)
        if (scope.hash !== restoreHash) await store.restore(worktree, restoreHash, exclude)
      }
      const pre = await store.capture(worktree, task.writes, exclude)
      crashPoint(`before:TaskIntent:${task.id}:${attempt}`)
      await append({
        type: "TaskIntent",
        runId,
        at: now(),
        taskId: task.id,
        attempt,
        argv: task.argv,
        writes: task.writes,
        reconciliation: task.reconciliation,
        retries: task.retries,
        preHash: pre.hash,
        ...(task.cwd ? { cwd: task.cwd } : {}),
        ...(task.outputs ? { outputs: task.outputs } : {}),
        ...(task.witness ? { witnessPath: task.witness.path } : {}),
        ...(task.timeoutMs ? { timeoutMs: task.timeoutMs } : {}),
      })
      crashPoint(`after:TaskIntent:${task.id}:${attempt}`)
    }

    const journalExit = async (
      task: Task,
      attempt: number,
      code: number | null,
      signal: NodeJS.Signals | null,
      orphan: boolean,
    ) => {
      crashPoint(`before:ProcessExited:${task.id}:${attempt}`)
      await append({
        type: "ProcessExited",
        runId,
        at: now(),
        taskId: task.id,
        attempt,
        code,
        signal,
        orphan,
      })
      crashPoint(`after:ProcessExited:${task.id}:${attempt}`)
    }

    const sealAndComplete = async (task: Task, attempt: number, exitCode: number | null, recovered: boolean) => {
      const live = attemptOf(current(), task.id, attempt)
      const intent = live.intent
      if (!intent) throw new Error(`missing intent for ${task.id}`)
      let snapshotHash = live.snapshots.find((item) => item.kind === "scope")?.hash
      let postHash = snapshotHash
      if (!snapshotHash) {
        const post = await store.capture(worktree, task.writes, exclude)
        postHash = post.hash
        crashPoint(`before:SnapshotSealed:${task.id}:${attempt}`)
        await append({
          type: "SnapshotSealed",
          runId,
          at: now(),
          taskId: task.id,
          attempt,
          hash: post.hash,
          kind: "scope",
        })
        snapshotHash = post.hash
        crashPoint(`after:SnapshotSealed:${task.id}:${attempt}`)
      }
      if (attemptOf(current(), task.id, attempt).completed) return
      crashPoint(`before:TaskCompleted:${task.id}:${attempt}`)
      await append({
        type: "TaskCompleted",
        runId,
        at: now(),
        taskId: task.id,
        attempt,
        postHash: postHash ?? snapshotHash,
        snapshotHash,
        exitCode,
        recovered,
      })
      crashPoint(`after:TaskCompleted:${task.id}:${attempt}`)
    }

    const classifyAttempt = async (task: Task, attempt: number) => {
      const live = attemptOf(current(), task.id, attempt)
      const intent = live.intent
      if (!intent) throw new Error(`missing intent for ${task.id}`)
      const scope = await store.capture(worktree, intent.writes, exclude)
      const outputs = countOutputs(worktree, intent.outputs)
      const decision = classifyUnobserved({
        reconciliation: intent.reconciliation,
        hasProcessStarted: Boolean(live.started),
        scopeUnchanged: scope.hash === intent.preHash,
        witness: readWitness(worktree, intent.witnessPath, intent),
        outputsDeclared: outputs.declared,
        outputsPresent: outputs.present,
        outputsTotal: outputs.total,
      })
      crashPoint(`before:RecoveryDecision:${task.id}:${attempt}`)
      await append({
        type: "RecoveryDecision",
        runId,
        at: now(),
        taskId: task.id,
        attempt,
        classification: decision.classification,
        action: decision.action,
        preHash: intent.preHash,
        observedHash: scope.hash,
        reason: decision.reason,
      })
      crashPoint(`after:RecoveryDecision:${task.id}:${attempt}`)
      if (decision.action === "complete_without_rerun") {
        await sealAndComplete(task, attempt, live.exited?.code ?? 0, true)
      }
    }

    const failAttempt = async (task: Task, attempt: number) => {
      const live = attemptOf(current(), task.id, attempt)
      const intent = live.intent
      const exited = live.exited
      if (!intent || !exited) throw new Error(`cannot fail ${task.id}#${attempt}`)
      const post = await store.capture(worktree, intent.writes, exclude)
      const unchanged = post.hash === intent.preHash
      const priorFailures = (current().attempts.get(task.id) ?? []).filter((item) => item.failed).length
      const retriesLeft = priorFailures < task.retries
      if (!unchanged) {
        const outputs = countOutputs(worktree, intent.outputs)
        const partial =
          outputs.declared && outputs.present > 0 && outputs.present < outputs.total
        const action = task.reconciliation === "restore_and_retry" && retriesLeft ? "restore_and_retry" : "block"
        await append({
          type: "RecoveryDecision",
          runId,
          at: now(),
          taskId: task.id,
          attempt,
          classification: partial ? "partial" : "uncertain",
          action,
          preHash: intent.preHash,
          observedHash: post.hash,
          reason:
            action === "restore_and_retry"
              ? "The failed process changed its write scope. The pre-execution snapshot will be restored for a new attempt."
              : "The failed process changed its write scope. It is not retried automatically.",
        })
      }
      crashPoint(`before:TaskFailed:${task.id}:${attempt}`)
      await append({
        type: "TaskFailed",
        runId,
        at: now(),
        taskId: task.id,
        attempt,
        postHash: post.hash,
        exitCode: exited.code,
        signal: exited.signal,
        reason:
          exited.signal !== null
            ? `process ended with signal ${exited.signal}`
            : `process exited ${exited.code ?? "unknown"}`,
      })
      crashPoint(`after:TaskFailed:${task.id}:${attempt}`)
    }

    const noteObservedSuccess = async (task: Task, attempt: number) => {
      const live = attemptOf(current(), task.id, attempt)
      const intent = live.intent
      if (!intent) return
      if (live.decisions.some((item) => item.action === "complete_without_rerun" || item.action === "accept_current")) {
        return
      }
      const scope = await store.capture(worktree, intent.writes, exclude)
      crashPoint(`before:RecoveryDecision:${task.id}:${attempt}`)
      await append({
        type: "RecoveryDecision",
        runId,
        at: now(),
        taskId: task.id,
        attempt,
        classification: "effects_observed",
        action: "complete_without_rerun",
        preHash: intent.preHash,
        observedHash: scope.hash,
        reason: "Process exit 0 was durable before completion was recorded. The task is not run again.",
      })
      crashPoint(`after:RecoveryDecision:${task.id}:${attempt}`)
    }

    const drive = async (task: Task) => {
      for (let guard = 0; guard < 30; guard += 1) {
        const attempts = current().attempts.get(task.id) ?? []
        const last = attempts.at(-1)
        const key = last ? `${task.id}:${last.attempt}` : ""
        const step = stepFor(task, attempts, {
          intentAtStartup: key ? intentAtStartup.has(key) : false,
          exitAtStartup: key ? exitAtStartup.has(key) : false,
          pidAlive: last?.started ? pidAlive(last.started.pid) : false,
        })
        switch (step.kind) {
          case "completed":
          case "blocked":
          case "failed":
            return
          case "intent":
            await writeIntent(task, step.nextAttempt, step.restoreHash)
            break
          case "spawn": {
            const live = attemptOf(current(), task.id, step.attempt)
            const intent = live.intent
            if (!intent) throw new Error(`missing intent for ${task.id}`)
            crashPoint(`before:ProcessStarted:${task.id}:${step.attempt}`)
            const env: NodeJS.ProcessEnv = { ...process.env, ...options.extraEnv }
            delete env.CAIRN_CRASH_AT
            env.CAIRN_TASK_ID = task.id
            env.CAIRN_ATTEMPT = String(step.attempt)
            env.CAIRN_PRE_HASH = intent.preHash
            if (intent.witnessPath) env.CAIRN_WITNESS_PATH = intent.witnessPath
            const result = await runProcess({
              argv: intent.argv,
              cwd: resolveCwd(worktree, intent.cwd),
              env,
              timeoutMs: intent.timeoutMs,
              signal: options.signal,
              onSpawn: async (pid) => {
                await append({
                  type: "ProcessStarted",
                  runId,
                  at: now(),
                  taskId: task.id,
                  attempt: step.attempt,
                  pid,
                })
                crashPoint(`after:ProcessStarted:${task.id}:${step.attempt}`)
              },
            })
            await journalExit(task, step.attempt, result.code, result.signal, false)
            break
          }
          case "kill-orphan":
            killGroup(step.pid)
            {
              const deadline = Date.now() + 2000
              while (pidAlive(step.pid) && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 20))
              }
            }
            await journalExit(task, step.attempt, null, "SIGKILL", true)
            break
          case "classify":
            await classifyAttempt(task, step.attempt)
            break
          case "complete":
            if (step.recovered) await noteObservedSuccess(task, step.attempt)
            await sealAndComplete(task, step.attempt, step.exitCode, step.recovered)
            break
          case "fail":
            await failAttempt(task, step.attempt)
            break
          default:
            throw new Error(`unhandled step for ${task.id}`)
        }
      }
      throw new Error(`task ${task.id} did not settle`)
    }

    for (let guard = 0; guard < 100; guard += 1) {
      const snapshot = current()
      const views = workflow.tasks.map((task) => viewTask(task, snapshot.attempts.get(task.id) ?? []))
      const completed = new Set(views.filter((task) => task.status === "completed").map((task) => task.id))
      const terminal = new Set(
        views.filter((task) => task.status === "completed" || task.status === "failed" || task.status === "blocked").map((task) => task.id),
      )
      const batch = selectBatch(workflow, completed, terminal, concurrency)
      if (batch.length === 0) break
      await Promise.all(batch.map((task) => drive(task)))
    }

    return buildReport(runId, workflow, current())
  } finally {
    await journal.close()
    release()
  }
}

function viewTask(task: Task, attempts: readonly Attempt[]): TaskReport {
  const last = attempts.at(-1)
  if (!last?.intent) return { id: task.id, status: "pending", attempt: 0 }
  const decision = last.decisions.at(-1)
  const base = {
    id: task.id,
    attempt: last.attempt,
    preHash: last.intent.preHash,
    ...(decision ? { classification: decision.classification, reason: decision.reason } : {}),
    ...(last.completed ? { postHash: last.completed.postHash } : {}),
    ...(last.failed ? { postHash: last.failed.postHash, reason: last.failed.reason } : {}),
  }
  if (last.completed) return { ...base, status: "completed" }
  if (decision?.action === "block") return { ...base, status: "blocked" }
  if (last.failed) {
    const failures = attempts.filter((item) => item.failed).length
    const unchanged = last.failed.postHash === last.intent.preHash
    if (decision?.action === "restore_and_retry" || decision?.action === "retry_new_attempt") {
      return { ...base, status: "running" }
    }
    if (unchanged && failures <= task.retries) return { ...base, status: "running" }
    return { ...base, status: "failed" }
  }
  if (decision?.action === "accept_current" || decision?.action === "complete_without_rerun") {
    return { ...base, status: "running" }
  }
  return { ...base, status: "running" }
}

function buildReport(runId: string, workflow: Workflow, model: RunModel): RunReport {
  if (model.damaged) {
    return { runId, status: "damaged", tasks: [], damageReason: model.damageReason ?? "journal damaged" }
  }
  const tasks = workflow.tasks.map((task) => viewTask(task, model.attempts.get(task.id) ?? []))
  let status: RunReport["status"] = "completed"
  if (tasks.some((task) => task.status === "blocked")) status = "blocked"
  else if (tasks.some((task) => task.status === "failed")) status = "failed"
  else if (tasks.some((task) => task.status !== "completed")) status = "failed"
  return { runId, status, tasks }
}

async function peekSettled(stateDir: string, runId: string): Promise<boolean> {
  const file = journalFile(stateDir, runId)
  if (!existsSync(file)) return false
  const journal = await Journal.open(file)
  try {
    if (journal.damaged) return false
    const model = fold(journal.records, false)
    if (!model.started) return false
    const report = buildReport(runId, model.started.workflow, model)
    return report.status === "completed" || report.status === "failed"
  } finally {
    await journal.close()
  }
}

export async function listRuns(stateDir: string): Promise<RunReport[]> {
  const ids = await listRunIds(stateDir)
  const reports: RunReport[] = []
  for (const runId of ids) {
    const file = journalFile(stateDir, runId)
    if (!existsSync(file)) continue
    const bytes = await readFile(file)
    const replay = replayBuffer(bytes)
    const model = fold(replay.records, replay.status === "damaged", replay.reason)
    if (!model.started) {
      reports.push({ runId, status: "idle", tasks: [] })
      continue
    }
    reports.push(buildReport(runId, model.started.workflow, model))
  }
  return reports
}

export async function readRunDetail(stateDir: string, runId: string) {
  const file = journalFile(stateDir, runId)
  const bytes = existsSync(file) ? await readFile(file) : Buffer.alloc(0)
  const replay = replayBuffer(bytes)
  const model = fold(replay.records, replay.status === "damaged", replay.reason)
  const report = model.started
    ? buildReport(runId, model.started.workflow, model)
    : { runId, status: "idle" as const, tasks: [] as TaskReport[], damageReason: model.damageReason }
  if (model.damaged) report.status = "damaged"
  const snapshots = model.records
    .filter((record) => record.event.type === "SnapshotSealed")
    .map((record) => {
      const event = record.event
      if (event.type !== "SnapshotSealed") return undefined
      return { hash: event.hash, kind: event.kind, taskId: event.taskId, attempt: event.attempt }
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
  const journal = model.records.map((record) => ({
    seq: record.seq,
    type: record.event.type,
    taskId: "taskId" in record.event ? record.event.taskId : null,
    checksum: record.checksum,
    at: record.event.at,
  }))
  return {
    ...report,
    damageReason: model.damageReason ?? report.damageReason,
    worktree: model.started?.worktree ?? "",
    workflowId: model.started?.workflow.id ?? "",
    snapshots,
    journal,
    initialSnapshot: model.started?.treeSnapshot,
  }
}
