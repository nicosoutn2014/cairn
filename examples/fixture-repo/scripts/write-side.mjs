import fs from "node:fs"
import path from "node:path"

const side = process.argv[2]
if (!side) process.exit(2)

if (side === "b" && process.env.CAIRN_HOLD === "1") {
  if (process.env.MARKER) fs.writeFileSync(process.env.MARKER, "b")
  await new Promise(() => {
    setInterval(() => {}, 1000)
  })
}

if (side === "a" && process.env.WAIT_MARKER) {
  const deadline = Date.now() + 5000
  while (!fs.existsSync(process.env.WAIT_MARKER)) {
    if (Date.now() > deadline) {
      console.error("timed out waiting for sibling")
      process.exit(2)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

fs.mkdirSync(side, { recursive: true })
const countPath = path.join(side, "count.txt")
const previous = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8")) : 0
fs.writeFileSync(countPath, String(previous + 1))
fs.writeFileSync(path.join(side, "out.txt"), `${side}\n`)
