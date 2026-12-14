import { useEffect, useState } from "react"

type RunSummary = { runId: string; status: string; workflowId?: string }

type TaskView = {
  id: string
  status: string
  attempt: number
  classification?: string
  reason?: string
  preHash?: string
  postHash?: string
}

type SnapshotView = { hash: string; kind: string; taskId: string | null; attempt: number | null }

type JournalView = { seq: number; type: string; taskId: string | null; checksum: string; at: string }

type RunDetail = {
  id?: string
  runId?: string
  status: string
  worktree?: string
  workflowId?: string
  damageReason?: string
  tasks: TaskView[]
  snapshots: SnapshotView[]
  journal: JournalView[]
}

function shortHash(value: string | undefined): string {
  if (!value) return ""
  return value.slice(0, 12)
}

export function App() {
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [selected, setSelected] = useState<string>("")
  const [detail, setDetail] = useState<RunDetail | null>(null)
  const [error, setError] = useState("")
  const [restoring, setRestoring] = useState("")

  useEffect(() => {
    let stop = false
    const tick = async () => {
      try {
        const response = await fetch("/api/runs")
        if (!response.ok) throw new Error(`runs ${response.status}`)
        const body = (await response.json()) as RunSummary[]
        if (stop) return
        setRuns(body)
        setSelected((current) => current || body[0]?.runId || "")
        setError("")
      } catch (cause) {
        if (!stop) setError(cause instanceof Error ? cause.message : "cannot reach the engine")
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), 1000)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (!selected) return
    let stop = false
    const tick = async () => {
      try {
        const response = await fetch(`/api/runs/${selected}`)
        if (!response.ok) throw new Error(`run ${response.status}`)
        const body = (await response.json()) as RunDetail
        if (!stop) setDetail(body)
      } catch (cause) {
        if (!stop) setError(cause instanceof Error ? cause.message : "cannot read the run")
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), 1000)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [selected])

  async function restore(hash: string) {
    setRestoring(hash)
    setError("")
    try {
      const response = await fetch(`/api/runs/${selected}/restore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hash }),
      })
      if (!response.ok) {
        const body = (await response.json()) as { error?: string }
        throw new Error(body.error ?? `restore ${response.status}`)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "restore failed")
    } finally {
      setRestoring("")
    }
  }

  const runId = detail?.runId || detail?.id || selected

  return (
    <main>
      <header>
        <div>
          <h1>Cairn</h1>
          <p>Local workflow journal</p>
        </div>
        {detail ? (
          <span className="status" data-status={detail.status}>
            {detail.status}
          </span>
        ) : null}
      </header>

      {error ? <p className="error">{error}</p> : null}

      {runs.length === 0 ? (
        <p>No runs in this state directory. Start one with <span className="mono">cairn run</span>.</p>
      ) : (
        <div className="row">
          <label htmlFor="run">Run</label>
          <select id="run" value={selected} onChange={(event) => setSelected(event.target.value)}>
            {runs.map((run) => (
              <option key={run.runId} value={run.runId}>
                {run.runId} ({run.status})
              </option>
            ))}
          </select>
        </div>
      )}

      {detail ? (
        <>
          <p className="muted">
            {detail.workflowId ? `${detail.workflowId} · ` : ""}
            <span className="mono">{runId}</span>
            {detail.worktree ? ` · ${detail.worktree}` : ""}
          </p>
          {detail.damageReason ? <p className="error">{detail.damageReason}</p> : null}

          <h2>Tasks</h2>
          <table>
            <thead>
              <tr>
                <th>Task</th>
                <th>Status</th>
                <th>Attempt</th>
                <th>Class</th>
                <th>Scope</th>
              </tr>
            </thead>
            <tbody>
              {detail.tasks.map((task) => (
                <tr key={task.id}>
                  <td className="mono">{task.id}</td>
                  <td>
                    <span className="status" data-status={task.status}>
                      {task.status}
                    </span>
                  </td>
                  <td>{task.attempt || ""}</td>
                  <td>
                    {task.classification ?? ""}
                    {task.reason ? <div className="muted">{task.reason}</div> : null}
                  </td>
                  <td className="mono">
                    {shortHash(task.preHash)}
                    {task.postHash ? ` → ${shortHash(task.postHash)}` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Snapshots</h2>
          <table>
            <thead>
              <tr>
                <th>Kind</th>
                <th>Task</th>
                <th>Hash</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {detail.snapshots.map((snapshot) => (
                <tr key={`${snapshot.kind}-${snapshot.hash}-${snapshot.taskId ?? ""}`}>
                  <td>{snapshot.kind}</td>
                  <td className="mono">{snapshot.taskId ?? ""}</td>
                  <td className="mono">{shortHash(snapshot.hash)}</td>
                  <td>
                    <button type="button" disabled={restoring === snapshot.hash} onClick={() => void restore(snapshot.hash)}>
                      {restoring === snapshot.hash ? "Restoring" : "Restore"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Journal</h2>
          <table>
            <thead>
              <tr>
                <th>Seq</th>
                <th>Event</th>
                <th>Task</th>
                <th>Checksum</th>
              </tr>
            </thead>
            <tbody>
              {detail.journal.map((record) => (
                <tr key={record.seq}>
                  <td>{record.seq}</td>
                  <td className="mono">{record.type}</td>
                  <td className="mono">{record.taskId ?? ""}</td>
                  <td className="mono">{shortHash(record.checksum)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </main>
  )
}
