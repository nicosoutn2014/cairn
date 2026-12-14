export function crashPoint(id: string): void {
  if (process.env.CAIRN_CRASH_AT === id) {
    process.kill(process.pid, "SIGKILL")
  }
}
