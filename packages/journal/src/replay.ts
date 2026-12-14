import { canonicalJson, journalEnvelopeSchema, sha256Buffer, ZERO_CHECKSUM } from "@cairn/protocol"
import type { JournalEvent } from "@cairn/protocol"

const MAX_RECORD = 16_000_000

export type StoredRecord = {
  seq: number
  prev: string
  checksum: string
  event: JournalEvent
}

export type ReplayResult = {
  status: "ok" | "torn" | "damaged"
  records: StoredRecord[]
  validLength: number
  reason?: string
}

/**
 * Walk an append-only byte log.
 * An incomplete final frame is a torn tail. A checksum or chain break with
 * bytes after the bad frame is damage: the valid prefix is kept and the
 * suffix is left on disk.
 */
export function replayBuffer(buf: Buffer): ReplayResult {
  const records: StoredRecord[] = []
  let offset = 0
  let prev = ZERO_CHECKSUM
  let expectSeq = 1

  while (offset < buf.length) {
    if (buf.length - offset < 4) {
      return { status: "torn", records, validLength: offset }
    }
    const length = buf.readUInt32BE(offset)
    const framed = 4 + length + 32
    if (length <= 0 || length > MAX_RECORD || offset + framed > buf.length) {
      return { status: "torn", records, validLength: offset }
    }
    const payload = buf.subarray(offset + 4, offset + 4 + length)
    const stored = buf.subarray(offset + 4 + length, offset + framed)
    const actual = sha256Buffer(payload)
    const hasMore = offset + framed < buf.length
    if (!actual.equals(stored)) {
      if (!hasMore) return { status: "torn", records, validLength: offset }
      return {
        status: "damaged",
        records,
        validLength: offset,
        reason: `checksum mismatch at offset ${offset}`,
      }
    }

    let text: string
    let parsed: unknown
    try {
      text = payload.toString("utf8")
      parsed = JSON.parse(text) as unknown
    } catch {
      if (!hasMore) return { status: "torn", records, validLength: offset }
      return {
        status: "damaged",
        records,
        validLength: offset,
        reason: `invalid JSON at offset ${offset}`,
      }
    }
    if (canonicalJson(parsed) !== text) {
      return {
        status: "damaged",
        records,
        validLength: offset,
        reason: `non-canonical record at offset ${offset}`,
      }
    }
    const envelope = journalEnvelopeSchema.safeParse(parsed)
    if (!envelope.success) {
      return {
        status: "damaged",
        records,
        validLength: offset,
        reason: `invalid event at offset ${offset}`,
      }
    }
    if (envelope.data.seq !== expectSeq || envelope.data.prev !== prev) {
      return {
        status: "damaged",
        records,
        validLength: offset,
        reason: `chain break at seq ${envelope.data.seq}`,
      }
    }
    const checksum = actual.toString("hex")
    records.push({
      seq: envelope.data.seq,
      prev: envelope.data.prev,
      checksum,
      event: envelope.data.event,
    })
    prev = checksum
    expectSeq += 1
    offset += framed
  }

  return { status: "ok", records, validLength: offset }
}
