import { z } from "zod"

export const reconciliationSchema = z.enum(["block", "accept_witness", "restore_and_retry"])
export type Reconciliation = z.infer<typeof reconciliationSchema>

const taskIdSchema = z.string().regex(/^[A-Za-z0-9_-]+$/)
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)

export const taskSchema = z.object({
  id: taskIdSchema,
  deps: z.array(taskIdSchema).default([]),
  argv: z.array(z.string().min(1)).min(1),
  cwd: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
  retries: z.number().int().nonnegative().default(0),
  reconciliation: reconciliationSchema.default("block"),
  witness: z
    .object({
      path: z.string().min(1),
    })
    .optional(),
  writes: z.array(z.string()).default([]),
  reads: z.array(z.string()).optional(),
  outputs: z.array(z.string()).optional(),
})

export const workflowSchema = z.object({
  id: taskIdSchema,
  tasks: z.array(taskSchema).min(1),
})

export type Task = z.output<typeof taskSchema>
export type Workflow = z.output<typeof workflowSchema>

export function parseWorkflow(input: unknown): Workflow {
  return workflowSchema.parse(input)
}

const stamp = {
  runId: z.string().min(1),
  at: z.string().min(1),
}

export const runStartedSchema = z.object({
  type: z.literal("RunStarted"),
  ...stamp,
  workflow: workflowSchema,
  worktree: z.string().min(1),
  treeSnapshot: hashSchema,
})

export const taskIntentSchema = z.object({
  type: z.literal("TaskIntent"),
  ...stamp,
  taskId: taskIdSchema,
  attempt: z.number().int().positive(),
  argv: z.array(z.string().min(1)).min(1),
  cwd: z.string().min(1).optional(),
  writes: z.array(z.string()),
  outputs: z.array(z.string()).optional(),
  reconciliation: reconciliationSchema,
  witnessPath: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
  retries: z.number().int().nonnegative(),
  preHash: hashSchema,
})

export const processStartedSchema = z.object({
  type: z.literal("ProcessStarted"),
  ...stamp,
  taskId: taskIdSchema,
  attempt: z.number().int().positive(),
  pid: z.number().int().positive(),
})

export const processExitedSchema = z.object({
  type: z.literal("ProcessExited"),
  ...stamp,
  taskId: taskIdSchema,
  attempt: z.number().int().positive(),
  code: z.number().int().nullable(),
  signal: z.string().nullable(),
  orphan: z.boolean(),
})

export const snapshotSealedSchema = z.object({
  type: z.literal("SnapshotSealed"),
  ...stamp,
  taskId: taskIdSchema.nullable(),
  attempt: z.number().int().positive().nullable(),
  hash: hashSchema,
  kind: z.enum(["initial", "scope"]),
})

export const taskCompletedSchema = z.object({
  type: z.literal("TaskCompleted"),
  ...stamp,
  taskId: taskIdSchema,
  attempt: z.number().int().positive(),
  postHash: hashSchema,
  snapshotHash: hashSchema,
  exitCode: z.number().int().nullable(),
  recovered: z.boolean(),
})

export const taskFailedSchema = z.object({
  type: z.literal("TaskFailed"),
  ...stamp,
  taskId: taskIdSchema,
  attempt: z.number().int().positive(),
  postHash: hashSchema,
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  reason: z.string(),
})

export const classificationSchema = z.enum([
  "not_applied",
  "effects_observed",
  "witness_committed",
  "partial",
  "uncertain",
  "operator_accepted",
])
export type Classification = z.infer<typeof classificationSchema>

export const recoveryActionSchema = z.enum([
  "resume",
  "retry_new_attempt",
  "complete_without_rerun",
  "block",
  "restore_and_retry",
  "accept_current",
])
export type RecoveryAction = z.infer<typeof recoveryActionSchema>

export const recoveryDecisionSchema = z.object({
  type: z.literal("RecoveryDecision"),
  ...stamp,
  taskId: taskIdSchema,
  attempt: z.number().int().positive(),
  classification: classificationSchema,
  action: recoveryActionSchema,
  preHash: hashSchema,
  observedHash: hashSchema,
  reason: z.string(),
})

export const journalEventSchema = z.discriminatedUnion("type", [
  runStartedSchema,
  taskIntentSchema,
  processStartedSchema,
  processExitedSchema,
  snapshotSealedSchema,
  taskCompletedSchema,
  taskFailedSchema,
  recoveryDecisionSchema,
])

export type JournalEvent = z.infer<typeof journalEventSchema>
export type RunStartedEvent = z.infer<typeof runStartedSchema>
export type TaskIntentEvent = z.infer<typeof taskIntentSchema>
export type ProcessStartedEvent = z.infer<typeof processStartedSchema>
export type ProcessExitedEvent = z.infer<typeof processExitedSchema>
export type SnapshotSealedEvent = z.infer<typeof snapshotSealedSchema>
export type TaskCompletedEvent = z.infer<typeof taskCompletedSchema>
export type TaskFailedEvent = z.infer<typeof taskFailedSchema>
export type RecoveryDecisionEvent = z.infer<typeof recoveryDecisionSchema>

export function parseJournalEvent(input: unknown): JournalEvent {
  return journalEventSchema.parse(input)
}

export const journalEnvelopeSchema = z.object({
  seq: z.number().int().positive(),
  prev: z.string().regex(/^[a-f0-9]{64}$/),
  event: journalEventSchema,
})

export type JournalEnvelope = z.infer<typeof journalEnvelopeSchema>
