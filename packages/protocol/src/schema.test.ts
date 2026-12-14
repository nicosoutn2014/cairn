import { describe, expect, it } from "vitest"
import { prefixesOverlap } from "./scope.ts"
import { parseJournalEvent, parseWorkflow } from "./schema.ts"

const hash = "a".repeat(64)

describe("workflow schema", () => {
  it("fills execution defaults", () => {
    const workflow = parseWorkflow({
      id: "demo",
      tasks: [{ id: "build", argv: ["node", "build.js"] }],
    })
    expect(workflow.tasks[0]).toMatchObject({
      deps: [],
      retries: 0,
      reconciliation: "block",
      writes: [],
    })
  })

  it("rejects shell-style task ids", () => {
    expect(() =>
      parseWorkflow({
        id: "demo",
        tasks: [{ id: "build task", argv: ["node"] }],
      }),
    ).toThrow()
  })
})

describe("journal events", () => {
  it("accepts a task intent and rejects a bad hash", () => {
    const event = parseJournalEvent({
      type: "TaskIntent",
      runId: "run_1",
      at: "2026-01-01T00:00:00.000Z",
      taskId: "build",
      attempt: 1,
      argv: ["node", "build.js"],
      writes: ["build"],
      reconciliation: "block",
      retries: 0,
      preHash: hash,
    })
    expect(event.type).toBe("TaskIntent")
    expect(() =>
      parseJournalEvent({
        type: "TaskIntent",
        runId: "run_1",
        at: "2026-01-01T00:00:00.000Z",
        taskId: "build",
        attempt: 1,
        argv: ["node"],
        writes: [],
        reconciliation: "block",
        retries: 0,
        preHash: "nope",
      }),
    ).toThrow()
  })
})

describe("write scopes", () => {
  it("treats an empty scope as read-only", () => {
    expect(prefixesOverlap([], ["src"])).toBe(false)
    expect(prefixesOverlap(["src"], ["src/a"])).toBe(true)
    expect(prefixesOverlap(["a"], ["b"])).toBe(false)
    expect(prefixesOverlap(["."], ["a"])).toBe(true)
  })
})
