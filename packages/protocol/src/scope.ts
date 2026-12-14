/** Normalize a write/read prefix. "." means the whole worktree. */
export function normalizePrefix(prefix: string): string {
  const trimmed = prefix.replace(/^\.\//, "").replace(/\/+$/, "")
  if (trimmed === "" || trimmed === ".") return "."
  if (trimmed.split("/").includes("..")) {
    throw new Error(`prefix escapes the worktree: ${prefix}`)
  }
  return trimmed
}

export function pathInPrefix(file: string, prefix: string): boolean {
  const normalized = normalizePrefix(prefix)
  if (normalized === ".") return true
  return file === normalized || file.startsWith(`${normalized}/`)
}

/**
 * Two write scopes overlap when a file could belong to both.
 * An empty scope is read-only and overlaps nothing.
 */
export function prefixesOverlap(left: readonly string[], right: readonly string[]): boolean {
  if (left.length === 0 || right.length === 0) return false
  const a = left.map((prefix) => normalizePrefix(prefix))
  const b = right.map((prefix) => normalizePrefix(prefix))
  for (const x of a) {
    for (const y of b) {
      if (x === "." || y === ".") return true
      if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) return true
    }
  }
  return false
}
