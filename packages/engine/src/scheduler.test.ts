import { describe, expect, it } from "vitest"
import { parseWorkflow } from "@cairn/protocol"
import { selectBatch, validateWorkflow, WorkflowError } from "./scheduler.ts"

function workflow(body: unknown) {
  return parseWorkflow(body)
}

describe("scheduler", () => {
  it("rejects cycles and unordered overlapping writers", () => {
    expect(() =>
      validateWorkflow(
        workflow({
          id: "cycle",
          tasks: [
            { id: "a", deps: ["b"], argv: ["true"], writes: ["a"] },
            { id: "b", deps: ["a"], argv: ["true"], writes: ["b"] },
          ],
        }),
      ),
    ).toThrow(WorkflowError)

    expect(() =>
      validateWorkflow(
        workflow({
          id: "overlap",
          tasks: [
            { id: "a", argv: ["true"], writes: ["out"] },
            { id: "b", argv: ["true"], writes: ["out/b"] },
          ],
        }),
      ),
    ).toThrow(/overlapping write scopes/)
  })

  it("runs disjoint tasks together and serializes an ordered overlap", () => {
    const dag = workflow({
      id: "dag",
      tasks: [
        { id: "b", argv: ["true"], writes: ["b"] },
        { id: "a", argv: ["true"], writes: ["a"] },
        { id: "c", deps: ["a"], argv: ["true"], writes: ["a/c"] },
      ],
    })
    validateWorkflow(dag)
    const first = selectBatch(dag, new Set(), new Set(), 4).map((task) => task.id)
    expect(first).toEqual(["a", "b"])
    const second = selectBatch(dag, new Set(["a"]), new Set(["a"]), 4).map((task) => task.id)
    expect(second).toEqual(["b", "c"])
  })
})
