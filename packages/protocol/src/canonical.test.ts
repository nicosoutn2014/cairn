import { describe, expect, it } from "vitest"
import { canonicalJson } from "./canonical.ts"
import { canonicalHash, sha256 } from "./hash.ts"

describe("canonicalJson", () => {
  it("sorts keys and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: true, c: null } })).toBe('{"a":{"c":null,"d":true},"b":1}')
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}')
  })

  it("preserves array order", () => {
    expect(canonicalJson({ items: [{ z: 1, a: 2 }, 3] })).toBe('{"items":[{"a":2,"z":1},3]}')
  })

  it("hashes the canonical bytes", () => {
    expect(canonicalHash({ b: 1, a: 2 })).toBe(sha256(canonicalJson({ a: 2, b: 1 })))
  })
})
