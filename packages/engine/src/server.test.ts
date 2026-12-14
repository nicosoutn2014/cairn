import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { cp } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import { runWorkflow } from "./run.ts"
import { startServer } from "./server.ts"

const fixture = fileURLToPath(new URL("../../../examples/fixture-repo/", import.meta.url))
const buildWorkflow = fileURLToPath(new URL("../../../examples/workflows/build-and-test.json", import.meta.url))

describe("serve", () => {
  it("lists a run and restores a sealed snapshot", async () => {
    const root = await mkdtemp(join(tmpdir(), "cairn-serve-"))
    const worktree = join(root, "work")
    const stateDir = join(root, "state")
    await cp(fixture, worktree, { recursive: true })
    const report = await runWorkflow({ stateDir, worktree, workflowPath: buildWorkflow })
    expect(report.status).toBe("completed")

    const server = await startServer({ stateDir, port: 0 })
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    try {
      const runs = (await fetch(`http://127.0.0.1:${port}/api/runs`).then((response) => response.json())) as Array<{
        id: string
        status: string
      }>
      expect(runs).toHaveLength(1)
      expect(runs[0]?.status).toBe("completed")
      const detail = (await fetch(`http://127.0.0.1:${port}/api/runs/${report.runId}`).then((response) =>
        response.json(),
      )) as {
        journal: Array<{ seq: number; checksum: string; type: string }>
        snapshots: Array<{ hash: string; kind: string }>
      }
      expect(detail.journal[0]?.checksum).toMatch(/^[a-f0-9]{64}$/)
      const initial = detail.snapshots.find((item) => item.kind === "initial")
      expect(initial).toBeTruthy()
      const restored = await fetch(`http://127.0.0.1:${port}/api/runs/${report.runId}/restore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hash: initial?.hash }),
      })
      expect(restored.ok).toBe(true)
      await expect(readFile(join(worktree, "build/out.txt"), "utf8")).rejects.toThrow()
      expect((await readFile(join(worktree, "data/input.txt"), "utf8")).trim()).toBe("hello")
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    }
  })
})
