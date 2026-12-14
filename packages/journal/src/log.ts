import { open, mkdir } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import type { FileHandle } from "node:fs/promises"
import { canonicalJson, journalEventSchema, sha256Buffer, ZERO_CHECKSUM } from "@cairn/protocol"
import type { JournalEvent } from "@cairn/protocol"
import { replayBuffer, type StoredRecord } from "./replay.ts"

async function writeAll(handle: FileHandle, buf: Buffer): Promise<void> {
  let offset = 0
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset)
    if (bytesWritten <= 0) throw new Error("short journal write")
    offset += bytesWritten
  }
}

export class JournalDamagedError extends Error {
  constructor(reason: string) {
    super(`journal damaged: ${reason}`)
    this.name = "JournalDamagedError"
  }
}

/**
 * Append-only checksum chain. Each append is fsynced before it resolves,
 * so a caller can treat a resolved append as durable across process death.
 */
export class Journal {
  private tail: Promise<void> = Promise.resolve()
  readonly file: string
  private readonly handle: FileHandle
  private readonly _records: StoredRecord[]
  private readonly _damaged: boolean
  private readonly _damageReason: string | undefined

  private constructor(
    file: string,
    handle: FileHandle,
    records: StoredRecord[],
    damaged: boolean,
    damageReason: string | undefined,
  ) {
    this.file = file
    this.handle = handle
    this._records = records
    this._damaged = damaged
    this._damageReason = damageReason
  }

  static async open(file: string): Promise<Journal> {
    await mkdir(dirname(file), { recursive: true })
    const existing = existsSync(file) ? readFileSync(file) : Buffer.alloc(0)
    const replay = replayBuffer(existing)
    if (replay.status === "torn" && replay.validLength !== existing.length) {
      const truncating = await open(file, "r+")
      try {
        await truncating.truncate(replay.validLength)
        await truncating.sync()
      } finally {
        await truncating.close()
      }
    }
    const handle = await open(file, "a")
    return new Journal(
      file,
      handle,
      replay.records,
      replay.status === "damaged",
      replay.reason,
    )
  }

  get records(): readonly StoredRecord[] {
    return this._records
  }

  get damaged(): boolean {
    return this._damaged
  }

  get damageReason(): string | undefined {
    return this._damageReason
  }

  append(event: JournalEvent): Promise<StoredRecord> {
    const run = this.tail.then(() => this.appendOne(event))
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async appendOne(event: JournalEvent): Promise<StoredRecord> {
    if (this._damaged) {
      throw new JournalDamagedError(this._damageReason ?? "unreadable suffix")
    }
    const parsed = journalEventSchema.parse(event)
    const seq = (this._records.at(-1)?.seq ?? 0) + 1
    const prev = this._records.at(-1)?.checksum ?? ZERO_CHECKSUM
    const text = canonicalJson({ seq, prev, event: parsed })
    const payload = Buffer.from(text, "utf8")
    const sum = sha256Buffer(payload)
    const head = Buffer.alloc(4)
    head.writeUInt32BE(payload.length)
    await writeAll(this.handle, Buffer.concat([head, payload, sum]))
    await this.handle.sync()
    const record: StoredRecord = {
      seq,
      prev,
      checksum: sum.toString("hex"),
      event: journalEventSchema.parse(JSON.parse(text).event),
    }
    this._records.push(record)
    return record
  }

  async close(): Promise<void> {
    await this.tail
    await this.handle.close()
  }
}
