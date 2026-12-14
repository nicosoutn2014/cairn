import { existsSync, readFileSync, statSync } from "node:fs"
import { assertInside } from "@cairn/snapshot"

export function countOutputs(
  worktree: string,
  outputs: readonly string[] | undefined,
): { declared: boolean; present: number; total: number } {
  if (!outputs || outputs.length === 0) return { declared: false, present: 0, total: 0 }
  let present = 0
  for (const rel of outputs) {
    const abs = assertInside(worktree, rel)
    if (existsSync(abs) && statSync(abs).isFile()) present += 1
  }
  return { declared: true, present, total: outputs.length }
}

export function readWitness(
  worktree: string,
  witnessPath: string | undefined,
  expected: { taskId: string; attempt: number; preHash: string },
): "absent" | "valid" | "malformed" {
  if (!witnessPath) return "absent"
  const abs = assertInside(worktree, witnessPath)
  if (!existsSync(abs) || !statSync(abs).isFile()) return "absent"
  try {
    const parsed = JSON.parse(readFileSync(abs, "utf8")) as {
      taskId?: unknown
      attempt?: unknown
      preHash?: unknown
      status?: unknown
    }
    if (
      parsed.taskId === expected.taskId &&
      parsed.attempt === expected.attempt &&
      parsed.preHash === expected.preHash &&
      parsed.status === "committed"
    ) {
      return "valid"
    }
    return "malformed"
  } catch {
    return "malformed"
  }
}
