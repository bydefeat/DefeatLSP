import { readdir, readFile, stat } from "node:fs/promises"
import { basename, extname, join, sep } from "node:path"

/** Files that can hold DefeatScript: .ds files, and TS/JS files with `code:` strings. */
export const SOURCE_EXTENSIONS = new Set([".ds", ".ts", ".js", ".mjs", ".cjs", ".tsx", ".jsx", ".mts", ".cts"])
/** The glob a client watches for them. */
export const SOURCE_GLOB = "**/*.{ds,ts,js,mjs,cjs,tsx,jsx,mts,cts}"
const SKIPPED = new Set(["node_modules", "dist", "out", "build", "coverage"])

export interface ScanLimits {
  /** files read at most (default 2000) */
  maxFiles?: number
  /** a larger file is left out (default 1 MB) */
  maxBytes?: number
}

/** Whether a folder is left out of a scan: dependencies, build output, and hidden folders (.git, ...). */
export const skippedFolder = (name: string) => SKIPPED.has(name) || name.startsWith(".")

/** Whether a path names a file a scan reads: a source file, not a declaration file, in no skipped folder. */
export function scanned(path: string, root?: string): boolean {
  const ext = extname(path)
  if (!SOURCE_EXTENSIONS.has(ext) || /\.d\.[cm]?ts$/.test(path)) return false
  const rel = root && path.startsWith(root) ? path.slice(root.length) : path
  return !rel
    .split(sep)
    .slice(0, -1)
    .some((part) => part && skippedFolder(part))
}

/**
 * The source files under roots with their text, folder by folder, at most maxFiles of them and none larger
 * than maxBytes. A file or folder that cannot be read is left out. Links are not followed.
 */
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
