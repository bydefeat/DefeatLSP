import { readFileSync, statSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"

export const SOURCE_EXTENSIONS = new Set([".ds", ".ts", ".js", ".mjs", ".cjs", ".tsx", ".jsx", ".mts", ".cts"])
export const SOURCE_GLOB = "**/*.{ds,ts,js,mjs,cjs,tsx,jsx,mts,cts}"
const SKIPPED = new Set(["node_modules", "dist", "out", "build", "coverage"])
export const MAX_BYTES = 1024 * 1024

export interface ScanLimits {
  maxFiles?: number
  maxBytes?: number
  onLimit?: () => void
}

export const commandFoldersOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : ["commands"]

export const skippedFolder = (name: string) => SKIPPED.has(name) || name.startsWith(".")

export function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path)
  return !!rel && !isAbsolute(rel) && rel.split(sep)[0] !== ".."
}

export function scanned(path: string, root?: string): boolean {
  const ext = extname(path)
  if (!SOURCE_EXTENSIONS.has(ext) || /\.d\.[cm]?ts$/.test(path)) return false
  const rel = root && inside(root, path) ? relative(root, path) : path
  return !rel
    .split(sep)
    .slice(0, -1)
    .some((part) => part && skippedFolder(part))
}

const PACKAGE = /^@bydefeat\/defeatscript(?:\/|$)/
const IMPORT = /(?:\bfrom|\bimport|\brequire)\s*(?:\(\s*)?["']([^"'\r\n]+)["']/g
const MODULE_EXTENSIONS = [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs", ".tsx", ".jsx"]
const reexports = new Map<string, boolean>()

const importsOf = (text: string) => Array.from(text.matchAll(IMPORT), (m) => m[1] as string)

export function readSource(path: string, maxBytes = MAX_BYTES): string | undefined {
  try {
    const s = statSync(path)
    return s.isFile() && s.size <= maxBytes ? readFileSync(path, "utf8") : undefined
  } catch {
    return undefined
  }
}

export function cachedFiles<T>(make: (path: string, text: string) => T, read = readSource) {
  const cache = new Map<string, { stamp: string; value: T | undefined }>()
  const get = (path: string, maxBytes = MAX_BYTES): T | undefined => {
    let stamp: string
    try {
      const s = statSync(path)
      stamp = `${s.mtimeMs}:${s.size}`
    } catch {
      cache.delete(path)
      return undefined
    }
    const hit = cache.get(path)
    if (hit?.stamp === stamp) return hit.value
    const text = read(path, maxBytes)
    const value = text === undefined ? undefined : make(path, text)
    cache.set(path, { stamp, value })
    return value
  }
  return Object.assign(get, { clear: () => cache.clear() })
}

function reexporter(base: string): boolean {
  let hit = reexports.get(base)
  if (hit !== undefined) return hit
  const stem = base.replace(/\.[cm]?[jt]sx?$/, "")
  const candidates = [
    ...MODULE_EXTENSIONS.map((e) => stem + e),
    ...MODULE_EXTENSIONS.map((e) => join(base, `index${e}`)),
  ]
  hit = false
  for (const c of candidates) {
    const text = readSource(c)
    if (text === undefined) continue
    hit = importsOf(text).some((s) => PACKAGE.test(s))
    break
  }
  reexports.set(base, hit)
  return hit
}

export const forgetImports = () => reexports.clear()

export const commandFile = (path: string, folders: readonly string[], commandFolders: readonly string[]) =>
  folders.some((f) => commandFolders.some((c) => inside(resolve(f, c), path)))

export function defeatFile(
  path: string | undefined,
  text: string,
  folders: readonly string[],
  commandFolders: readonly string[],
): boolean {
  if (path && commandFile(path, folders, commandFolders)) return true
  const specifiers = importsOf(text)
  if (specifiers.some((s) => PACKAGE.test(s))) return true
  return !!path && specifiers.some((s) => s.startsWith(".") && reexporter(resolve(dirname(path), s)))
}

export async function* workspaceFiles<T = string>(
  roots: readonly string[],
  limits: ScanLimits = {},
  read: (path: string, maxBytes: number) => T | undefined = readSource as (path: string, maxBytes: number) => T,
): AsyncGenerator<{ path: string; text: T }> {
  const maxFiles = limits.maxFiles ?? 2000
  const maxBytes = limits.maxBytes ?? MAX_BYTES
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
      const text = read(path, maxBytes)
      if (text === undefined) continue
      if (count++ >= maxFiles) return limits.onLimit?.()
      yield { path, text }
    }
  }
}
