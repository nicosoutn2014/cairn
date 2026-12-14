import type { Task } from "@cairn/protocol"
import type { Attempt } from "./model.ts"

export type Step =
  | { kind: "completed" }
  | { kind: "blocked"; classification?: string; reason?: string }
  | { kind: "failed"; reason?: string }
  | { kind: "intent"; nextAttempt: number; restoreHash?: string }
  | { kind: "spawn"; attempt: number }
  | { kind: "kill-orphan"; attempt: number; pid: number }
  | { kind: "classify"; attempt: number }
  | { kind: "complete"; attempt: number; recovered: boolean; exitCode: number | null }
  | { kind: "fail"; attempt: number }

export type StepContext = {
  intentAtStartup: boolean
  exitAtStartup: boolean
  pidAlive: boolean
}

/** Next durable step for one task, derived only from journaled attempts plus pid liveness. */
export function stepFor(task: Task, attempts: readonly Attempt[], ctx: StepContext): Step {
  const last = attempts.at(-1)
  if (!last?.intent) return { kind: "intent", nextAttempt: 1 }

  const decision = last.decisions.at(-1)
  if (last.completed) return { kind: "completed" }
  if (decision?.action === "block") {
    return { kind: "blocked", classification: decision.classification, reason: decision.reason }
  }
  if (decision?.action === "complete_without_rerun" || decision?.action === "accept_current") {
    return { kind: "complete", attempt: last.attempt, recovered: true, exitCode: last.exited?.code ?? 0 }
  }
  if (decision?.action === "retry_new_attempt") return { kind: "intent", nextAttempt: last.attempt + 1 }
  if (decision?.action === "restore_and_retry") {
    return { kind: "intent", nextAttempt: last.attempt + 1, restoreHash: last.intent.preHash }
  }
  if (last.failed) {
    const failures = attempts.filter((item) => item.failed).length
    const unchanged = last.failed.postHash === last.intent.preHash
    if (unchanged && failures <= task.retries) return { kind: "intent", nextAttempt: last.attempt + 1 }
    return { kind: "failed", reason: last.failed.reason }
  }
  if (decision?.action === "resume" && !last.started && !last.exited) {
    return { kind: "spawn", attempt: last.attempt }
  }
  if (!last.started && !last.exited) {
    return ctx.intentAtStartup ? { kind: "classify", attempt: last.attempt } : { kind: "spawn", attempt: last.attempt }
  }
  if (last.started && !last.exited) {
    if (ctx.pidAlive) return { kind: "kill-orphan", attempt: last.attempt, pid: last.started.pid }
    return { kind: "classify", attempt: last.attempt }
  }
  if (last.exited?.orphan) {
    if (!decision) return { kind: "classify", attempt: last.attempt }
    return { kind: "failed", reason: decision.reason }
  }
  if (last.exited && last.exited.code === 0 && last.exited.signal === null) {
    return { kind: "complete", attempt: last.attempt, recovered: ctx.exitAtStartup, exitCode: 0 }
  }
  if (last.exited) return { kind: "fail", attempt: last.attempt }
  return { kind: "failed", reason: `task ${task.id} attempt ${last.attempt} is not actionable` }
}
