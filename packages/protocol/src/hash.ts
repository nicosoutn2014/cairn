import { createHash } from "node:crypto"
import { canonicalJson } from "./canonical.ts"

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

export function sha256Buffer(data: Buffer): Buffer {
  return createHash("sha256").update(data).digest()
}

export function canonicalHash(value: unknown): string {
  return sha256(canonicalJson(value))
}

export const ZERO_CHECKSUM = "0".repeat(64)
