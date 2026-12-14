import { mkdtemp, readFile, writeFile, mkdir, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { SnapshotStore } from "./store.ts"

async function fixture(): Promise<{ root: string; store: SnapshotStore; objects: string }> {
  const root = await mkdtemp(join(tmpdir(), "cairn-tree-"))
  const objects = await mkdtemp(join(tmpdir(), "cairn-objects-"))
  await mkdir(join(root, "keep"), { recursive: true })
  await writeFile(join(root, "keep", "a.txt"), "alpha")
  await writeFile(join(root, "keep", "b.txt"), "beta")
  return { root, objects, store: new SnapshotStore(objects) }
}

describe("SnapshotStore", () => {
  it("stores identical bytes once and restores a previous scope", async () => {
    const { root, store, objects } = await fixture()
    await writeFile(join(root, "keep", "c.txt"), "alpha")
    const first = await store.capture(root, ["keep"])
    await writeFile(join(root, "keep", "a.txt"), "changed")
    await writeFile(join(root, "keep", "extra.txt"), "new")
    await writeFile(join(root, "keep", "b.txt"), "beta")
    const second = await store.capture(root, ["keep"])
    expect(second.hash).not.toBe(first.hash)

    const blobFiles: string[] = []
    const walk = async (dir: string) => {
      for (const name of await readdir(dir, { withFileTypes: true })) {
        const abs = join(dir, name.name)
        if (name.isDirectory()) await walk(abs)
        else if (name.isFile() && !abs.includes(`${join("objects", "tmp")}`) && !abs.endsWith(".json")) blobFiles.push(abs)
      }
    }
    await walk(objects)
    const alphaHashes = first.manifest.entries.filter((entry) => entry.path.endsWith("a.txt") || entry.path.endsWith("c.txt"))
    expect(alphaHashes[0]?.hash).toBe(alphaHashes[1]?.hash)
    expect(blobFiles.filter((file) => file.includes(alphaHashes[0]?.hash.slice(2) ?? "missing"))).toHaveLength(1)

    await store.restore(root, first.hash)
    expect(await readFile(join(root, "keep", "a.txt"), "utf8")).toBe("alpha")
    expect(await readFile(join(root, "keep", "b.txt"), "utf8")).toBe("beta")
    await expect(readFile(join(root, "keep", "extra.txt"), "utf8")).rejects.toThrow()
    const restored = await store.capture(root, ["keep"])
    expect(restored.hash).toBe(first.hash)
  })

  it("ignores an interrupted temp blob", async () => {
    const { store, objects, root } = await fixture()
    const tmp = join(objects, "tmp")
    await mkdir(tmp, { recursive: true })
    await writeFile(join(tmp, "partial-blob"), "not a finished object")
    expect(await store.cleanupTmp()).toBe(1)
    expect(await readdir(tmp)).toEqual([])
    const captured = await store.capture(root, ["keep"])
    expect((await store.getManifest(captured.hash)).entries).toHaveLength(2)
  })

  it("uses a stable hash for an empty read-only scope", async () => {
    const { store, root } = await fixture()
    const left = await store.capture(root, [])
    const right = await store.capture(root, [])
    expect(left.hash).toBe(right.hash)
    expect(left.manifest.entries).toEqual([])
  })
})
