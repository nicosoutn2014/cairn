import fs from "node:fs"

const out = fs.readFileSync("build/out.txt", "utf8")
if (!out.startsWith("built ")) process.exit(1)
fs.writeFileSync("build/test-result.txt", "pass\n")
