import fs from "node:fs"
import path from "node:path"

if (process.env.CAIRN_HOLD === "1") {
  await new Promise(() => {
    setInterval(() => {}, 1000)
  })
}

const root = process.cwd()
fs.mkdirSync(path.join(root, "build"), { recursive: true })
const countPath = path.join(root, "build", "count.txt")
const previous = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8")) : 0
fs.writeFileSync(countPath, String(previous + 1))
const input = fs.readFileSync(path.join(root, "data", "input.txt"), "utf8").trim()
fs.writeFileSync(path.join(root, "build", "out.txt"), `built ${input}\n`)
