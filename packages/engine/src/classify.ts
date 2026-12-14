import type { Reconciliation } from "@cairn/protocol"

export type UnobservedClass = "not_applied" | "witness_committed" | "partial" | "uncertain"

export type UnobservedAction =
  | "resume"
  | "retry_new_attempt"
  | "complete_without_rerun"
  | "block"
  | "restore_and_retry"

export type UnobservedDecision = {
  classification: UnobservedClass
  action: UnobservedAction
  reason: string
}

/**
 * Classify an attempt whose successful exit was not durable.
 * A dirty scope is never treated as success unless a valid witness was requested.
 */
export function classifyUnobserved(input: {
  reconciliation: Reconciliation
  hasProcessStarted: boolean
  scopeUnchanged: boolean
  witness: "absent" | "valid" | "malformed"
  outputsDeclared: boolean
  outputsPresent: number
  outputsTotal: number
}): UnobservedDecision {
  if (input.scopeUnchanged) {
    if (!input.hasProcessStarted) {
      return {
        classification: "not_applied",
        action: "resume",
        reason: "Write scope matches the pre-execution hash and the process was not started.",
      }
    }
    return {
      classification: "not_applied",
      action: "retry_new_attempt",
      reason: "The process is gone and the write scope is unchanged, so a new attempt can run.",
    }
  }

  if (input.witness === "valid" && input.reconciliation === "accept_witness") {
    return {
      classification: "witness_committed",
      action: "complete_without_rerun",
      reason:
        "A witness matching this attempt and pre-hash is present. Effects are accepted without rerunning. The witness does not prove earlier writes were fsynced.",
    }
  }

  const partial =
    input.witness === "malformed" ||
    (input.outputsDeclared && input.outputsPresent > 0 && input.outputsPresent < input.outputsTotal)
  const classification = partial ? "partial" : "uncertain"
  const reason = partial
    ? "The write scope changed, but the task did not finish a clean commit. Declared outputs are incomplete or the witness is malformed."
    : "The write scope changed, but no observed successful exit or valid witness proves the task committed. The attempt is not marked complete and is not repeated."

  if (input.reconciliation === "restore_and_retry") {
    return {
      classification,
      action: "restore_and_retry",
      reason: `${reason} Policy restore_and_retry will restore the pre-execution snapshot and run a new attempt.`,
    }
  }
  return { classification, action: "block", reason }
}
