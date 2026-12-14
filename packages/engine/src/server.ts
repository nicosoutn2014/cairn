import { createReadStream, existsSync, statSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { extname, resolve, sep } from "node:path"
import { SnapshotStore } from "@cairn/snapshot"
import { listRuns, objectsDir, readRunDetail, stateExclude } from "./run.ts"

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
}

function sendJson(response: import("node:http").ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  })
  response.end(payload)
}

export async function restoreSnapshot(stateDir: string, runId: string, hash: string): Promise<void> {
  const detail = await readRunDetail(stateDir, runId)
  if (!detail.worktree) throw new Error("run has no worktree")
  const known = detail.snapshots.some((item) => item.hash === hash) || detail.initialSnapshot === hash
  if (!known) throw new Error(`snapshot ${hash} is not sealed in this run`)
  const store = new SnapshotStore(objectsDir(stateDir))
  await store.restore(detail.worktree, hash, stateExclude(detail.worktree, stateDir))
}

function readBody(request: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")))
    request.on("error", reject)
  })
}

export function startServer(options: {
  stateDir: string
  port: number
  host?: string
  uiDir?: string
}): Promise<Server> {
  const host = options.host ?? "127.0.0.1"
  if (host !== "127.0.0.1" && host !== "::1") throw new Error("cairn serve binds to loopback only")
  const stateDir = resolve(options.stateDir)
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/api/health") {
        sendJson(response, 200, { ok: true })
        return
      }
      if (url.pathname === "/api/runs" && request.method === "GET") {
        sendJson(response, 200, await listRuns(stateDir))
        return
      }
      const detailMatch = url.pathname.match(/^\/api\/runs\/([^/]+)$/)
      if (detailMatch && request.method === "GET") {
        const runId = decodeURIComponent(detailMatch[1] ?? "")
        sendJson(response, 200, await readRunDetail(stateDir, runId))
        return
      }
      const journalMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/journal$/)
      if (journalMatch && request.method === "GET") {
        const runId = decodeURIComponent(journalMatch[1] ?? "")
        const detail = await readRunDetail(stateDir, runId)
        sendJson(response, 200, { damaged: detail.status === "damaged", records: detail.journal })
        return
      }
      const restoreMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/restore$/)
      if (restoreMatch && request.method === "POST") {
        const runId = decodeURIComponent(restoreMatch[1] ?? "")
        const parsed = JSON.parse(await readBody(request)) as { hash?: string }
        if (!parsed.hash) {
          sendJson(response, 400, { error: "hash is required" })
          return
        }
        await restoreSnapshot(stateDir, runId, parsed.hash)
        sendJson(response, 200, { ok: true, hash: parsed.hash })
        return
      }
      if (options.uiDir && request.method === "GET") {
        const root = resolve(options.uiDir)
        const requested = (url.pathname === "/" ? "/index.html" : url.pathname).replace(/^\/+/, "")
        const file = resolve(root, requested)
        if ((file !== root && !file.startsWith(root + sep)) || !existsSync(file) || !statSync(file).isFile()) {
          sendJson(response, 404, { error: "not found" })
          return
        }
        response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" })
        createReadStream(file).pipe(response)
        return
      }
      sendJson(response, 404, { error: "not found" })
    } catch (error) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "request failed" })
    }
  })
  return new Promise((listenResolve) => {
    server.listen(options.port, host, () => listenResolve(server))
  })
}
