import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { JournalEvent } from "@cairn/protocol"
import { Journal } from "./log.ts"

const hash = "ab".repeat(32)
const files: string[] = []

async function tempJournal(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cairn-journal-"))
  const file = join(dir, "log")
  files.push(file)
  return file
}

function intent(taskId: string): JournalEvent {
  return {
    type: "TaskIntent",
    runId: "run_test",
    at: "2026-01-01T00:00:00.000Z",
    taskId,
    attempt: 1,
    argv: ["node", "task.js"],
    writes: ["build"],
    reconciliation: "block",
    retries: 0,
    preHash: hash,
  }
}

describe("Journal", () => {
  afterEach(() => {
    files.length = 0
  })

  it("appends a checksum chain and replays it", async () => {
    const file = await tempJournal()
    const journal = await Journal.open(file)
    const first = await journal.append(intent("one"))
    const second = await journal.append(intent("two"))
    expect(first.seq).toBe(1)
    expect(second.seq).toBe(2)
    expect(second.prev).toBe(first.checksum)
    await journal.close()

    const reopened = await Journal.open(file)
    expect(reopened.damaged).toBe(false)
    expect(reopened.records.map((record) => record.event.type)).toEqual(["TaskIntent", "TaskIntent"])
    expect(reopened.records[1]?.prev).toBe(reopened.records[0]?.checksum)
    await reopened.close()
  })

  it("drops a torn tail and accepts a new append", async () => {
    const file = await tempJournal()
    const journal = await Journal.open(file)
    await journal.append(intent("one"))
    await journal.append(intent("two"))
    await journal.append(intent("three"))
    await journal.close()

    const bytes = await readFile(file)
    await writeFile(file, bytes.subarray(0, bytes.length - 7))

    const reopened = await Journal.open(file)
    expect(reopened.damaged).toBe(false)
    expect(reopened.records).toHaveLength(2)
    const third = await reopened.append(intent("three"))
    expect(third.seq).toBe(3)
    await reopened.close()

    const durable = await readFile(file)
    expect(durable.length).toBeGreaterThan(bytes.length - 7)
  })

  it("quarantines a corrupt middle record without truncating it", async () => {
    const file = await tempJournal()
    const journal = await Journal.open(file)
    await journal.append(intent("one"))
    await journal.append(intent("two"))
    await journal.append(intent("three"))
    await journal.close()

    const bytes = Buffer.from(await readFile(file))
    const length = bytes.readUInt32BE(0)
    const secondStart = 4 + length + 32
    bytes[secondStart + 10] ^= 0xff
    await writeFile(file, bytes)
    const before = bytes.length

    const reopened = await Journal.open(file)
    expect(reopened.damaged).toBe(true)
    expect(reopened.damageReason).toMatch(/checksum mismatch/)
    expect(reopened.records).toHaveLength(1)
    await expect(reopened.append(intent("four"))).rejects.toThrow(/journal damaged/)
    await reopened.close()
    expect((await readFile(file)).length).toBe(before)
  })
})
