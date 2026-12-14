import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { canonicalJson, normalizePrefix, sha256 } from "@cairn/protocol"
import type { FileHandle } from "node:fs/promises"

const SKIP_DIRS = new Set([".git", ".cairn"])

export type ManifestEntry = {
  path: string
  mode: number
  hash: string
  size: number
}

export type Manifest = {
  prefixes: string[]
  entries: ManifestEntry[]
}

async function writeAll(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset)
    if (bytesWritten <= 0) throw new Error("short snapshot write")
    offset += bytesWritten
  }
}

async function fsyncDir(dir: string): Promise<void> {
  const handle = await open(dir, "r")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export function assertInside(root: string, rel: string): string {
  if (rel.includes("\0") || rel.split("/").includes("..")) {
    throw new Error(`path escapes the worktree: ${rel}`)
  }
  const rootAbs = resolve(root)
  const abs = resolve(rootAbs, rel)
  if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) {
    throw new Error(`path escapes the worktree: ${rel}`)
  }
  return abs
}

function isExcluded(rel: string, exclude: readonly string[]): boolean {
  return exclude.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))
}

async function walkFiles(
  root: string,
  dir: string,
  exclude: readonly string[],
  out: string[],
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const abs = join(dir, entry.name)
    const rel = relative(root, abs).split(sep).join("/")
    if (isExcluded(rel, exclude)) continue
    if (entry.isSymbolicLink()) throw new Error(`symlink is not supported: ${rel}`)
    if (entry.isDirectory()) await walkFiles(root, abs, exclude, out)
    else if (entry.isFile()) out.push(rel)
  }
}

async function listPrefix(root: string, prefix: string, exclude: readonly string[]): Promise<string[]> {
  const normalized = normalizePrefix(prefix)
  if (normalized !== ".") {
    const abs = join(root, normalized)
    let stats
    try {
      stats = await lstat(abs)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }
    if (stats.isSymbolicLink()) throw new Error(`symlink is not supported: ${normalized}`)
    if (stats.isFile()) return isExcluded(normalized, exclude) ? [] : [normalized]
    if (!stats.isDirectory()) return []
  }
  const start = normalized === "." ? root : join(root, normalized)
  const files: string[] = []
  await walkFiles(root, start, exclude, files)
  return files
}

export class SnapshotStore {
  private readonly root: string

  constructor(root: string) {
    this.root = root
  }

  async cleanupTmp(): Promise<number> {
    const tmp = join(this.root, "tmp")
    await mkdir(tmp, { recursive: true })
    const names = await readdir(tmp)
    await Promise.all(names.map((name) => rm(join(tmp, name), { recursive: true, force: true })))
    return names.length
  }

  blobPath(hash: string): string {
    return join(this.root, "sha256", hash.slice(0, 2), hash.slice(2))
  }

  async putBlob(data: Buffer): Promise<string> {
    const hash = sha256(data)
    const dest = this.blobPath(hash)
    if (!existsSync(dest)) {
      await mkdir(dirname(dest), { recursive: true })
      const tmpDir = join(this.root, "tmp")
      await mkdir(tmpDir, { recursive: true })
      const tmp = join(tmpDir, `${hash}.${process.pid}.${randomBytes(4).toString("hex")}`)
      const handle = await open(tmp, "w", 0o644)
      try {
        await writeAll(handle, data)
        await handle.sync()
      } finally {
        await handle.close()
      }
      if (process.env.CAIRN_CRASH_AT === "during:Snapshot") {
        process.kill(process.pid, "SIGKILL")
      }
      await rename(tmp, dest)
      await fsyncDir(dirname(dest))
    }
    return hash
  }

  async getBlob(hash: string): Promise<Buffer> {
    const data = await readFile(this.blobPath(hash))
    if (sha256(data) !== hash) throw new Error(`blob ${hash} failed its content hash`)
    return data
  }

  async putManifest(manifest: Manifest): Promise<string> {
    const sorted: Manifest = {
      prefixes: [...manifest.prefixes].sort(),
      entries: [...manifest.entries].sort((a, b) => a.path.localeCompare(b.path)),
    }
    return this.putBlob(Buffer.from(canonicalJson(sorted), "utf8"))
  }

  async getManifest(hash: string): Promise<Manifest> {
    const parsed = JSON.parse((await this.getBlob(hash)).toString("utf8")) as Manifest
    if (!parsed || !Array.isArray(parsed.entries) || !Array.isArray(parsed.prefixes)) {
      throw new Error(`blob ${hash} is not a snapshot manifest`)
    }
    return parsed
  }

  async capture(
    worktree: string,
    prefixes: readonly string[],
    exclude: readonly string[] = [],
  ): Promise<{ hash: string; manifest: Manifest }> {
    const normalized = prefixes.map((prefix) => normalizePrefix(prefix))
    const files = new Set<string>()
    if (normalized.length > 0) {
      for (const prefix of normalized) {
        for (const file of await listPrefix(worktree, prefix, exclude)) files.add(file)
      }
    }
    const entries: ManifestEntry[] = []
    for (const file of [...files].sort()) {
      const abs = assertInside(worktree, file)
      const stats = await lstat(abs)
      if (stats.isSymbolicLink()) throw new Error(`symlink is not supported: ${file}`)
      if (!stats.isFile()) continue
      const data = await readFile(abs)
      const hash = await this.putBlob(data)
      entries.push({ path: file, mode: stats.mode & 0o777, hash, size: data.length })
    }
    const manifest: Manifest = { prefixes: normalized, entries }
    const hash = await this.putManifest(manifest)
    return { hash, manifest }
  }

  async restore(worktree: string, hash: string, exclude: readonly string[] = []): Promise<void> {
    const manifest = await this.getManifest(hash)
    const wanted = new Set(manifest.entries.map((entry) => entry.path))
    for (const entry of manifest.entries) {
      const data = await this.getBlob(entry.hash)
      if (data.length !== entry.size) throw new Error(`blob size mismatch for ${entry.path}`)
      const abs = assertInside(worktree, entry.path)
      await mkdir(dirname(abs), { recursive: true })
      const tmp = `${abs}.cairn-tmp-${process.pid}-${randomBytes(3).toString("hex")}`
      const handle = await open(tmp, "w", entry.mode)
      try {
        await writeAll(handle, data)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await chmod(tmp, entry.mode)
      await rename(tmp, abs)
    }
    for (const prefix of manifest.prefixes) {
      const present = await listPrefix(worktree, prefix, exclude)
      for (const file of present) {
        if (!wanted.has(file)) await rm(assertInside(worktree, file), { force: true })
      }
    }
  }
}
