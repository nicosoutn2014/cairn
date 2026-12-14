import { describe, expect, it } from "vitest"
import { classifyUnobserved } from "./classify.ts"

const base = {
  reconciliation: "block" as const,
  hasProcessStarted: true,
  scopeUnchanged: false,
  witness: "absent" as const,
  outputsDeclared: false,
  outputsPresent: 0,
  outputsTotal: 0,
}

describe("classifyUnobserved", () => {
  it("resumes when nothing was started and the scope is unchanged", () => {
    const decision = classifyUnobserved({ ...base, hasProcessStarted: false, scopeUnchanged: true })
    expect(decision).toMatchObject({ classification: "not_applied", action: "resume" })
  })

  it("starts a new attempt when a started process left the scope unchanged", () => {
    const decision = classifyUnobserved({ ...base, scopeUnchanged: true })
    expect(decision.action).toBe("retry_new_attempt")
  })

  it("accepts a matching witness only when the task opted in", () => {
    const opted = classifyUnobserved({ ...base, reconciliation: "accept_witness", witness: "valid" })
    expect(opted.action).toBe("complete_without_rerun")
    const ignored = classifyUnobserved({ ...base, witness: "valid" })
    expect(ignored.action).toBe("block")
    expect(ignored.classification).toBe("uncertain")
  })

  it("blocks a dirty unobserved attempt instead of calling it complete", () => {
    const allOutputs = classifyUnobserved({
      ...base,
      outputsDeclared: true,
      outputsPresent: 1,
      outputsTotal: 1,
    })
    expect(allOutputs).toMatchObject({ classification: "uncertain", action: "block" })
    const someOutputs = classifyUnobserved({
      ...base,
      outputsDeclared: true,
      outputsPresent: 1,
      outputsTotal: 2,
    })
    expect(someOutputs.classification).toBe("partial")
    const malformed = classifyUnobserved({ ...base, witness: "malformed" })
    expect(malformed.classification).toBe("partial")
  })

  it("restores only when that policy was declared", () => {
    const decision = classifyUnobserved({ ...base, reconciliation: "restore_and_retry" })
    expect(decision.action).toBe("restore_and_retry")
  })
})
