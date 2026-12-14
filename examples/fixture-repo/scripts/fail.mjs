import fs from "node:fs"

const marker = process.env.MARKER
if (!marker) process.exit(2)
const previous = fs.existsSync(marker) ? Number(fs.readFileSync(marker, "utf8")) : 0
fs.writeFileSync(marker, String(previous + 1))
if (previous + 1 < 2) process.exit(1)
fs.mkdirSync("build", { recursive: true })
fs.writeFileSync("build/out.txt", "ok\n")
