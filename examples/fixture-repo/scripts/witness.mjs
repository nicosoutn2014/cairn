import fs from "node:fs"
import path from "node:path"

fs.mkdirSync("build", { recursive: true })
const countPath = "build/count.txt"
const previous = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8")) : 0
fs.writeFileSync(countPath, String(previous + 1))
fs.writeFileSync("build/out.txt", "witnessed\n")

const witnessPath = process.env.CAIRN_WITNESS_PATH
if (!witnessPath) process.exit(1)
const body = JSON.stringify({
  taskId: process.env.CAIRN_TASK_ID,
  attempt: Number(process.env.CAIRN_ATTEMPT),
  preHash: process.env.CAIRN_PRE_HASH,
  status: "committed",
})
fs.mkdirSync(path.dirname(witnessPath), { recursive: true })
const temporary = `${witnessPath}.tmp`
fs.writeFileSync(temporary, body)
fs.renameSync(temporary, witnessPath)
