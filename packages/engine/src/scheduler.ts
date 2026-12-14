import { prefixesOverlap } from "@cairn/protocol"
import type { Task, Workflow } from "@cairn/protocol"

export class WorkflowError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WorkflowError"
  }
}

function reaches(workflow: Workflow, id: string, target: string, seen = new Set<string>()): boolean {
  const task = workflow.tasks.find((item) => item.id === id)
  if (!task || seen.has(id)) return false
  seen.add(id)
  for (const dep of task.deps) {
    if (dep === target || reaches(workflow, dep, target, seen)) return true
  }
  return false
}

function assertAcyclic(workflow: Workflow): void {
  const visiting = new Set<string>()
  const done = new Set<string>()
  const visit = (id: string): void => {
    if (done.has(id)) return
    if (visiting.has(id)) throw new WorkflowError(`workflow ${workflow.id} has a cycle at ${id}`)
    visiting.add(id)
    const task = workflow.tasks.find((item) => item.id === id)
    if (!task) throw new WorkflowError(`missing task ${id}`)
    for (const dep of task.deps) visit(dep)
    visiting.delete(id)
    done.add(id)
  }
  for (const task of workflow.tasks) visit(task.id)
}

export function validateWorkflow(workflow: Workflow): void {
  const ids = new Set<string>()
  for (const task of workflow.tasks) {
    if (ids.has(task.id)) throw new WorkflowError(`duplicate task ${task.id}`)
    ids.add(task.id)
    if (task.reconciliation === "accept_witness" && !task.witness) {
      throw new WorkflowError(`task ${task.id} uses accept_witness but declares no witness`)
    }
  }
  for (const task of workflow.tasks) {
    for (const dep of task.deps) {
      if (!ids.has(dep)) throw new WorkflowError(`task ${task.id} depends on unknown task ${dep}`)
    }
  }
  assertAcyclic(workflow)
  for (let i = 0; i < workflow.tasks.length; i += 1) {
    for (let j = i + 1; j < workflow.tasks.length; j += 1) {
      const left = workflow.tasks[i]
      const right = workflow.tasks[j]
      if (!left || !right) continue
      if (!prefixesOverlap(left.writes, right.writes)) continue
      if (reaches(workflow, left.id, right.id) || reaches(workflow, right.id, left.id)) continue
      throw new WorkflowError(
        `tasks ${left.id} and ${right.id} have overlapping write scopes without an ordering dependency`,
      )
    }
  }
}

/** Ready tasks with pairwise disjoint write scopes, in stable id order. */
export function selectBatch(
  workflow: Workflow,
  completed: ReadonlySet<string>,
  terminal: ReadonlySet<string>,
  concurrency: number,
): Task[] {
  const candidates = workflow.tasks
    .filter((task) => !terminal.has(task.id) && task.deps.every((dep) => completed.has(dep)))
    .sort((a, b) => a.id.localeCompare(b.id))
  const batch: Task[] = []
  for (const task of candidates) {
    if (batch.length >= concurrency) break
    if (batch.some((other) => prefixesOverlap(other.writes, task.writes))) continue
    batch.push(task)
  }
  return batch
}
