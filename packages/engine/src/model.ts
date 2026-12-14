import type {
  ProcessExitedEvent,
  ProcessStartedEvent,
  RecoveryDecisionEvent,
  RunStartedEvent,
  SnapshotSealedEvent,
  TaskCompletedEvent,
  TaskFailedEvent,
  TaskIntentEvent,
} from "@cairn/protocol"
import type { StoredRecord } from "@cairn/journal"

export type Attempt = {
  attempt: number
  intent?: TaskIntentEvent
  started?: ProcessStartedEvent
  exited?: ProcessExitedEvent
  snapshots: SnapshotSealedEvent[]
  completed?: TaskCompletedEvent
  failed?: TaskFailedEvent
  decisions: RecoveryDecisionEvent[]
}

export type RunModel = {
  damaged: boolean
  damageReason?: string
  started?: RunStartedEvent
  attempts: Map<string, Attempt[]>
  records: readonly StoredRecord[]
}

function listFor(attempts: Map<string, Attempt[]>, taskId: string, attempt: number): Attempt {
  const list = attempts.get(taskId) ?? []
  let found = list.find((item) => item.attempt === attempt)
  if (!found) {
    found = { attempt, snapshots: [], decisions: [] }
    list.push(found)
    attempts.set(taskId, list)
  }
  return found
}

export function fold(records: readonly StoredRecord[], damaged: boolean, damageReason?: string): RunModel {
  const attempts = new Map<string, Attempt[]>()
  let started: RunStartedEvent | undefined
  for (const record of records) {
    const event = record.event
    switch (event.type) {
      case "RunStarted":
        started = event
        break
      case "SnapshotSealed":
        if (event.taskId !== null && event.attempt !== null) {
          listFor(attempts, event.taskId, event.attempt).snapshots.push(event)
        }
        break
      case "TaskIntent":
        listFor(attempts, event.taskId, event.attempt).intent = event
        break
      case "ProcessStarted":
        listFor(attempts, event.taskId, event.attempt).started = event
        break
      case "ProcessExited":
        listFor(attempts, event.taskId, event.attempt).exited = event
        break
      case "TaskCompleted":
        listFor(attempts, event.taskId, event.attempt).completed = event
        break
      case "TaskFailed":
        listFor(attempts, event.taskId, event.attempt).failed = event
        break
      case "RecoveryDecision":
        listFor(attempts, event.taskId, event.attempt).decisions.push(event)
        break
      default:
        break
    }
  }
  for (const list of attempts.values()) list.sort((a, b) => a.attempt - b.attempt)
  return { damaged, damageReason, started, attempts, records }
}
