function canonicalize(value: unknown): unknown {
  if (value === undefined) return undefined
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map((item) => canonicalize(item))
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    const child = canonicalize((value as Record<string, unknown>)[key])
    if (child !== undefined) out[key] = child
  }
  return out
}

/** Stable JSON: sorted keys, no insignificant whitespace, undefined omitted. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}
