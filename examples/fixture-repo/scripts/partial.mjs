import fs from "node:fs"

fs.mkdirSync("out", { recursive: true })
const countPath = "out/count.txt"
const previous = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8")) : 0
fs.writeFileSync(countPath, String(previous + 1))
fs.writeFileSync("out/a.txt", "a\n")
