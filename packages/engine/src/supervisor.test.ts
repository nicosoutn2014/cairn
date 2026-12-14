import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { pidAlive, runProcess } from "./supervisor.ts"

describe("runProcess", () => {
  it("runs an argv command in the worktree", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cairn-proc-"))
    await writeFile(
      join(dir, "write.mjs"),
      `import fs from "node:fs"; fs.writeFileSync("out.txt", "ok\\n")`,
    )
    const result = await runProcess({
      argv: [process.execPath, "write.mjs"],
      cwd: dir,
      env: process.env,
      onSpawn: async () => undefined,
    })
    expect(result.code).toBe(0)
    expect(await readFile(join(dir, "out.txt"), "utf8")).toBe("ok\n")
  })

  it("kills the process group on timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cairn-proc-"))
    await writeFile(join(dir, "sleep.mjs"), `setInterval(() => {}, 1000)\n`)
    let pid = 0
    const result = await runProcess({
      argv: [process.execPath, "sleep.mjs"],
      cwd: dir,
      env: process.env,
      timeoutMs: 200,
      onSpawn: async (spawned) => {
        pid = spawned
      },
    })
    expect(result.signal).toBe("SIGKILL")
    expect(pidAlive(pid)).toBe(false)
  })

  it("cancels a running process", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cairn-proc-"))
    await writeFile(join(dir, "sleep.mjs"), `setInterval(() => {}, 1000)\n`)
    const controller = new AbortController()
    const running = runProcess({
      argv: [process.execPath, "sleep.mjs"],
      cwd: dir,
      env: process.env,
      signal: controller.signal,
      onSpawn: async () => {
        controller.abort()
      },
    })
    const result = await running
    expect(result.code).not.toBe(0)
  })
})
