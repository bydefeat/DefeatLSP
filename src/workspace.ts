import { readdir, readFile, stat } from "node:fs/promises"
import { basename, extname, join, sep } from "node:path"

export const SOURCE_EXTENSIONS = new Set([".ds", ".ts", ".js", ".mjs", ".cjs", ".tsx", ".jsx", ".mts", ".cts"])
export const SOURCE_GLOB = "**/*.{ds,ts,js,mjs,cjs,tsx,jsx,mts,cts}"
const SKIPPED = new Set(["node_modules", "dist", "out", "build", "coverage"])

export interface ScanLimits {
  maxFiles?: number
  maxBytes?: number
}

export const skippedFolder = (name: string) => SKIPPED.has(name) || name.startsWith(".")

export function scanned(path: string, root?: string): boolean {
  const ext = extname(path)
  if (!SOURCE_EXTENSIONS.has(ext) || /\.d\.[cm]?ts$/.test(path)) return false
  const rel = root && path.startsWith(root) ? path.slice(root.length) : path
  return !rel
    .split(sep)
    .slice(0, -1)
    .some((part) => part && skippedFolder(part))
}

export async function* workspaceFiles(
  roots: readonly string[],
  limits: ScanLimits = {},
): AsyncGenerator<{ path: string; text: string }> {
  const maxFiles = limits.maxFiles ?? 2000
  const maxBytes = limits.maxBytes ?? 1024 * 1024
  let count = 0
  const queue = [...roots]
  while (queue.length) {
    const dir = queue.shift() as string
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      const path = join(dir, e.name)
      if (e.isDirectory()) {
        if (!skippedFolder(e.name)) queue.push(path)
        continue
      }
      if (!e.isFile() || !scanned(basename(path))) continue
      const size = (await stat(path).catch(() => undefined))?.size
      if (size === undefined || size > maxBytes) continue
      const text = await readFile(path, "utf8").catch(() => undefined)
      if (text === undefined) continue
      yield { path, text }
      if (++count >= maxFiles) return
    }
  }
}
