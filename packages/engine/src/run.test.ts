import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { runWorkflow } from "./run.ts"

const fixture = fileURLToPath(new URL("../../../examples/fixture-repo/", import.meta.url))
const buildWorkflow = fileURLToPath(new URL("../../../examples/workflows/build-and-test.json", import.meta.url))
const parallelWorkflow = fileURLToPath(new URL("../../../examples/workflows/parallel-disjoint.json", import.meta.url))

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "cairn-run-"))
  const worktree = join(root, "work")
  const stateDir = join(root, "state")
  await cp(fixture, worktree, { recursive: true })
  return { worktree, stateDir }
}

describe("runWorkflow", () => {
  it("runs a dependent dag to the expected tree", async () => {
    const { worktree, stateDir } = await workspace()
    const report = await runWorkflow({ stateDir, worktree, workflowPath: buildWorkflow })
    expect(report.status).toBe("completed")
    expect(await readFile(join(worktree, "build/out.txt"), "utf8")).toBe("built hello\n")
    expect(await readFile(join(worktree, "build/test-result.txt"), "utf8")).toBe("pass\n")
    expect(await readFile(join(worktree, "build/count.txt"), "utf8")).toBe("1")
  })

  it("runs disjoint writers together without mixing outputs", async () => {
    const { worktree, stateDir } = await workspace()
    const report = await runWorkflow({ stateDir, worktree, workflowPath: parallelWorkflow, concurrency: 2 })
    expect(report.status).toBe("completed")
    expect(await readFile(join(worktree, "a/out.txt"), "utf8")).toBe("a\n")
    expect(await readFile(join(worktree, "b/out.txt"), "utf8")).toBe("b\n")
    expect(await readFile(join(worktree, "a/count.txt"), "utf8")).toBe("1")
    expect(await readFile(join(worktree, "b/count.txt"), "utf8")).toBe("1")
  })

  it("retries a clean failure and does not retry past the limit", async () => {
    const { worktree, stateDir } = await workspace()
    const marker = join(worktree, "..", "marker.txt")
    const workflow = join(worktree, "retry.json")
    await writeFile(
      workflow,
      JSON.stringify({
        id: "retry",
        tasks: [
          {
            id: "flaky",
            argv: ["node", "scripts/fail.mjs"],
            writes: ["build"],
            outputs: ["build/out.txt"],
            retries: 1,
          },
        ],
      }),
    )
    const report = await runWorkflow({
      stateDir,
      worktree,
      workflowPath: workflow,
      extraEnv: { MARKER: marker },
    })
    expect(report.status).toBe("completed")
    expect(await readFile(marker, "utf8")).toBe("2")
    expect(await readFile(join(worktree, "build/out.txt"), "utf8")).toBe("ok\n")
  })

  it("records a timeout as an observed failure", async () => {
    const { worktree, stateDir } = await workspace()
    const workflow = join(worktree, "sleep.json")
    await writeFile(
      workflow,
      JSON.stringify({
        id: "sleep",
        tasks: [
          {
            id: "sleep",
            argv: ["node", "scripts/sleep.mjs"],
            writes: ["build"],
            timeoutMs: 200,
          },
        ],
      }),
    )
    const report = await runWorkflow({ stateDir, worktree, workflowPath: workflow })
    expect(report.status).toBe("failed")
    expect(report.tasks[0]?.reason).toMatch(/signal/)
  })

  it("rejects an unordered write-scope overlap", async () => {
    const { worktree, stateDir } = await workspace()
    const workflow = join(worktree, "bad.json")
    await writeFile(
      workflow,
      JSON.stringify({
        id: "bad",
        tasks: [
          { id: "a", argv: ["node", "scripts/compile.mjs"], writes: ["build"] },
          { id: "b", argv: ["node", "scripts/test.mjs"], writes: ["build"] },
        ],
      }),
    )
    await expect(runWorkflow({ stateDir, worktree, workflowPath: workflow })).rejects.toThrow(/overlapping/)
  })
})
