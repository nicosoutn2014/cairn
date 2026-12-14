import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"

export type ProcessResult = {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // The process is already gone.
    }
  }
}

function collect(child: ChildProcess, sink: "stdout" | "stderr"): string[] {
  const chunks: string[] = []
  child[sink]?.on("data", (chunk: Buffer) => {
    chunks.push(chunk.toString("utf8"))
    if (chunks.join("").length > 16_000) chunks.splice(0, chunks.length - 4)
  })
  return chunks
}

/**
 * Run an argv vector in its own process group. Timeout and cancellation kill
 * the group. The returned promise resolves only after the child has been reaped.
 */
export async function runProcess(options: {
  argv: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs?: number
  signal?: AbortSignal
  onSpawn: (pid: number) => Promise<void>
}): Promise<ProcessResult> {
  const [command, ...args] = options.argv
  if (!command) throw new Error("argv is empty")
  if (options.signal?.aborted) {
    return { code: null, signal: "SIGTERM", stdout: "", stderr: "cancelled before start" }
  }

  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const stdout = collect(child, "stdout")
  const stderr = collect(child, "stderr")
  const timedOut = { current: false }
  const exited = new Promise<ProcessResult>((resolve, reject) => {
    child.on("error", (error) => reject(error))
    child.on("close", (code, signal) => {
      resolve({
        code,
        signal: timedOut.current ? "SIGKILL" : signal,
        stdout: stdout.join("").slice(-8000),
        stderr: stderr.join("").slice(-8000),
      })
    })
  })
  const pid = child.pid
  if (!pid) throw new Error(`failed to spawn ${command}`)

  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut.current = true
          killGroup(pid)
        }, options.timeoutMs)
  const onAbort = () => {
    timedOut.current = true
    killGroup(pid)
  }
  options.signal?.addEventListener("abort", onAbort, { once: true })

  try {
    // Stop the child before it can mutate the worktree, so the pid record is
    // durable before effects. A crash inside onSpawn leaves a stopped orphan
    // whose pid is in the journal.
    try {
      process.kill(pid, "SIGSTOP")
    } catch {
      // The process already exited.
    }
    try {
      await options.onSpawn(pid)
    } catch (error) {
      killGroup(pid)
      throw error
    } finally {
      try {
        process.kill(pid, "SIGCONT")
      } catch {
        // The process already exited.
      }
    }
    return await exited
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener("abort", onAbort)
  }
}
