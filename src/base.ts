import {
  Arg,
  type ArgKind,
  arg,
  builtinModules,
  type Call,
  type FunctionDef,
  type Part,
  parse,
  Registry,
  type Span,
  stdlib,
} from "@bydefeat/defeatscript"

export type { Span }

export interface Position {
  line: number
  character: number
}

export interface Range {
  start: Position
  end: Position
}

export interface Doc {
  uri: string
  text: string
  script: boolean
}

export interface Literal {
  value: string
  start: number
  end: number
}

export interface Region {
  source: string
  map: number[]
  type?: Literal
  name?: Literal
  object?: { start: number; end: number }
}

export interface Meta {
  fn: FunctionDef
  module: string
  file?: string
  builtin?: boolean
}

const modules = [...stdlib, ...builtinModules]
export let registry = new Registry(...modules)
export const meta = new Map<string, Meta>()
const builtins = () => {
  for (const m of modules) for (const fn of m.functions) meta.set(fn.name, { fn, module: m.name, builtin: true })
}
builtins()

export function resetFunctions(): void {
  registry = new Registry(...modules)
  meta.clear()
  builtins()
}

type Source = { name?: string; functions: FunctionDef[]; file?: string }

export const messageOf = (e: unknown): string => {
  try {
    return e instanceof Error ? String(e.message) : String(e)
  } catch {
    return "an error that cannot be shown"
  }
}

const KINDS = new Set<string>(Object.keys(arg))
const TIERS = new Set<unknown>(["safe", "unsafe", "admin"])
const NAME = /^\$[A-Za-z_][A-Za-z0-9_]*$/

const looksLikeDef = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && typeof (v as { name?: unknown }).name === "string"
    ? (v as { name: string }).name.startsWith("$")
    : false

function copyDef(v: Record<string, unknown>): FunctionDef {
  const { name, run, description, tier, ignoreArgs, brackets, args } = v
  if (typeof name !== "string" || !NAME.test(name)) throw new Error("a function name must look like $name")
  const fail = (why: string) => new Error(`${name}: ${why}`)
  if (typeof run !== "function") throw fail("run is not a function")
  if (description !== undefined && typeof description !== "string") throw fail("description is not a string")
  if (tier !== undefined && !TIERS.has(tier)) throw fail("tier is not safe, unsafe or admin")
  if (ignoreArgs !== undefined && typeof ignoreArgs !== "boolean") throw fail("ignoreArgs is not a boolean")
  if (brackets !== undefined && typeof brackets !== "boolean") throw fail("brackets is not a boolean")
  if (args !== undefined && !Array.isArray(args)) throw fail("args is not an array")
  const list = [...((args ?? []) as unknown[])]
  const copies = list.map((a, i) => {
    const at = `argument ${i + 1}`
    if (typeof a !== "object" || a === null) throw fail(`${at} is not an object`)
    const { kind, isOptional, isRest, values } = a as Record<string, unknown>
    if (typeof kind !== "string" || !KINDS.has(kind)) throw fail(`${at} has no known kind (${[...KINDS].join(", ")})`)
    if (isOptional !== undefined && typeof isOptional !== "boolean") throw fail(`${at}: isOptional is not a boolean`)
    if (isRest !== undefined && typeof isRest !== "boolean") throw fail(`${at}: isRest is not a boolean`)
    if (isRest && i !== list.length - 1) throw fail(`${at}: only the last argument can be rest`)
    let names: readonly string[] | undefined
    if (values !== undefined) {
      if (!Array.isArray(values)) throw fail(`${at}: values is not an array`)
      names = Object.freeze([...(values as unknown[])].map((x) => (typeof x === "string" ? x : "")))
      if (names.includes("")) throw fail(`${at}: values must be non-empty strings`)
    }
    if (kind === "enum" && !names?.length) throw fail(`${at}: an enum argument needs values`)
    return Object.freeze(new Arg(kind as ArgKind, isOptional === true, isRest === true, names))
  })
  return Object.freeze({
    name,
    description,
    tier: tier as FunctionDef["tier"],
    ignoreArgs,
    brackets,
    args: Object.freeze(copies),
    run: run as FunctionDef["run"],
  })
}

const defsOf = (list: unknown, skipped: string[]): FunctionDef[] => {
  const fns: FunctionDef[] = []
  for (const v of [...(list as unknown[])]) {
    let name = "a function"
    try {
      if (!looksLikeDef(v)) continue
      name = typeof v.name === "string" ? v.name : name
      fns.push(copyDef(v))
    } catch (e) {
      const why = messageOf(e)
      skipped.push(why.startsWith(`${name}: `) ? why : `${name}: ${why}`)
    }
  }
  return fns
}

const sourcesOf = (name: string, value: unknown, skipped: string[]): Source[] => {
  if (Array.isArray(value)) {
    const fns = defsOf(value, skipped)
    return fns.length ? [{ name, functions: fns }] : []
  }
  if (looksLikeDef(value)) {
    const fns = defsOf([value], skipped)
    return fns.length ? [{ name, functions: fns }] : []
  }
  if (typeof value !== "object" || value === null) return []
  const { functions, name: own } = value as { functions?: unknown; name?: unknown }
  if (!Array.isArray(functions)) return []
  const fns = defsOf(functions, skipped)
  return fns.length ? [{ name: typeof own === "string" ? own : name, functions: fns }] : []
}

export function useFunctions(...sources: Source[]): number {
  const latest = new Map<string, Meta>()
  for (const src of sources)
    for (const fn of defsOf(src.functions, []))
      latest.set(fn.name, { fn, module: src.name ?? "extension", ...(src.file ? { file: src.file } : {}) })
  registry.replace(...[...latest.values()].map((m) => m.fn))
  for (const [name, m] of latest) meta.set(name, m)
  return latest.size
}

let reloads = 0

const CONDITIONS = ["import", "node", "module", "default"]

const pick = (v: unknown): string | undefined => {
  if (typeof v === "string") return v
  if (Array.isArray(v)) {
    for (const x of v) {
      const t = pick(x)
      if (t !== undefined) return t
    }
    return undefined
  }
  if (typeof v === "object" && v !== null)
    for (const [k, x] of Object.entries(v)) {
      if (!CONDITIONS.includes(k)) continue
      const t = pick(x)
      if (t !== undefined) return t
    }
  return undefined
}

const INDEX = ["index.js", "index.mjs", "index.cjs"]

async function fileOf(path: string): Promise<string | undefined> {
  const { stat } = await import("node:fs/promises")
  const { join } = await import("node:path")
  const candidates = [path, `${path}.js`, `${path}.mjs`, `${path}.cjs`, ...INDEX.map((x) => join(path, x))]
  for (const c of candidates) if ((await stat(c).catch(() => undefined))?.isFile()) return c
}

async function entryOf(dir: string, sub: string): Promise<string> {
  const { existsSync, readFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const file = join(dir, "package.json")
  const pkg = (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) as {
    name?: string
    exports?: unknown
    module?: unknown
    main?: unknown
  }
  const exp = pkg.exports
  if (exp === undefined) {
    if (sub !== ".") return (await fileOf(join(dir, sub))) ?? join(dir, sub)
    for (const field of [pkg.module, pkg.main]) {
      const found = typeof field === "string" && field ? await fileOf(join(dir, field)) : undefined
      if (found) return found
    }
    for (const x of INDEX) if (existsSync(join(dir, x))) return join(dir, x)
    throw new Error(`Cannot find the main file of ${pkg.name ?? dir}`)
  }
  const map = (
    typeof exp === "object" && exp !== null && !Array.isArray(exp) && Object.keys(exp).some((k) => k.startsWith("."))
      ? exp
      : { ".": exp }
  ) as Record<string, unknown>
  let target = pick(map[sub])
  if (target === undefined)
    for (const [key, value] of Object.entries(map)) {
      const star = key.indexOf("*")
      const [before, after] = [key.slice(0, star), key.slice(star + 1)]
      if (star < 0 || !sub.startsWith(before) || !sub.endsWith(after) || sub.length < key.length - 1) continue
      target = pick(value)?.replaceAll("*", sub.slice(before.length, sub.length - after.length))
      if (target !== undefined) break
    }
  if (target === undefined) throw new Error(`"${sub}" is not exported by ${pkg.name ?? dir}`)
  return join(dir, target)
}

async function resolveImport(specifier: string, root: string): Promise<string> {
  const { existsSync } = await import("node:fs")
  const { dirname, join } = await import("node:path")
  const parts = specifier.split("/")
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string)
  const sub = `.${specifier.slice(name.length)}`
  for (let dir = root; ; dir = dirname(dir)) {
    const pkg = join(dir, "node_modules", name)
    if (existsSync(join(pkg, "package.json"))) return entryOf(pkg, sub)
    if (dirname(dir) === dir) throw new Error(`Cannot find package "${name}" from ${root}`)
  }
}

async function locateExtension(specifier: string, root: string): Promise<string> {
  const { createRequire } = await import("node:module")
  const { isAbsolute, resolve } = await import("node:path")
  const { stat } = await import("node:fs/promises")
  if (specifier.startsWith(".") || isAbsolute(specifier)) {
    const path = resolve(root, specifier)
    const found = await stat(path).catch(() => undefined)
    if (!found) throw new Error(`Cannot find ${path}`)
    return found.isDirectory() ? entryOf(path, ".") : path
  }
  try {
    return createRequire(resolve(root, "package.json")).resolve(specifier)
  } catch {
    return resolveImport(specifier, root)
  }
}

export async function loadExtensions(
  specifiers: string[],
  roots: string | readonly string[],
  options: { fresh?: boolean } = {},
): Promise<{ loaded: string[]; failed: { specifier: string; error: string }[] }> {
  const { createRequire } = await import("node:module")
  const { pathToFileURL } = await import("node:url")
  const list = typeof roots === "string" ? [roots] : roots
  const require = createRequire(import.meta.url)
  const loaded: string[] = []
  const failed: { specifier: string; error: string }[] = []
  for (const specifier of specifiers) {
    try {
      let path: string | undefined
      let missing: unknown
      for (const root of list) {
        try {
          path = await locateExtension(specifier, root)
          break
        } catch (e) {
          missing ??= e
        }
      }
      if (path === undefined) throw missing ?? new Error(`Cannot find ${specifier}`)
      if (options.fresh) delete require.cache[path]
      const url = pathToFileURL(path).href + (options.fresh ? `?reload=${++reloads}` : "")
      const mod = (await import(url)) as Record<string, unknown>
      const sources: Source[] = []
      const broken: string[] = []
      for (const key of Object.keys(mod)) {
        const skipped: string[] = []
        try {
          const value = mod[key]
          const offered = key === "definitions" && typeof value === "function" ? await value() : value
          sources.push(...sourcesOf(specifier, offered, skipped).map((x) => ({ ...x, file: path })))
        } catch (e) {
          skipped.push(messageOf(e))
        }
        for (const why of skipped) if (!broken.includes(`${key}: ${why}`)) broken.push(`${key}: ${why}`)
      }
      if (!sources.length)
        throw new Error(broken.length ? `no usable export (${broken.join("; ")})` : "exports no DefeatScript functions")
      useFunctions(...sources)
      loaded.push(specifier)
      if (broken.length) failed.push({ specifier, error: `some exports were skipped: ${broken.join("; ")}` })
    } catch (e) {
      failed.push({ specifier, error: messageOf(e) })
    }
  }
  return { loaded, failed }
}

export const doc = (uri: string, text: string, languageId?: string): Doc => ({
  uri,
  text,
  script: languageId ? /^(type|java)script/.test(languageId) : /\.[cm]?[jt]sx?$/.test(uri),
})

const JS_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0", "\n": "" }
const JS_ESCAPE = /\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|u\{([\da-fA-F]+)\}|\r\n?|([\s\S]))/y
const WORD = /[\p{ID_Start}$_\\][\p{ID_Continue}$\\]*/uy
const NUMBER = /\d[\w.]*/y
const SPACE = /\s/
const BEFORE_REGEX = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
])

function literal(text: string, start: number): Region | undefined {
  const quote = text[start]
  let i = start + 1
  let source = ""
  const map: number[] = []
  while (i < text.length && text[i] !== quote) {
    if (quote === "`" ? text.startsWith("${", i) : text[i] === "\n" || text[i] === "\r") return undefined
    if (text[i] === "\\") {
      JS_ESCAPE.lastIndex = i
      const e = JS_ESCAPE.exec(text)
      const hex = e?.[1] ?? e?.[2] ?? e?.[3]
      const next = e?.[4] ?? ""
      const point = hex ? Number.parseInt(hex, 16) : -1
      const cooked = point > 0x10ffff ? "" : point >= 0 ? String.fromCodePoint(point) : (JS_ESCAPES[next] ?? next)
      for (let k = 0; k < cooked.length; k++) map.push(i)
      source += cooked
      i = e ? JS_ESCAPE.lastIndex : i + 1
      continue
    }
    if (text[i] === "\r") {
      map.push(i)
      source += "\n"
      i += text[i + 1] === "\n" ? 2 : 1
      continue
    }
    map.push(i)
    source += text[i]
    i++
  }
  if (text[i] !== quote) return undefined
  map.push(i)
  return { source, map }
}

function skipTrivia(text: string, i: number): number {
  for (;;) {
    if (SPACE.test(text[i] ?? "")) i++
    else if (text.startsWith("//", i)) i = lineEnd(text, i)
    else if (text.startsWith("/*", i)) i = blockEnd(text, i)
    else return i
  }
}

const matchAt = (re: RegExp, text: string, i: number) => {
  re.lastIndex = i
  return re.exec(text) ? re.lastIndex : -1
}

const EOL = /[\n\r]/g
const lineEnd = (text: string, i: number) => {
  EOL.lastIndex = i
  return EOL.exec(text) ? EOL.lastIndex - 1 : text.length
}

const blockEnd = (text: string, i: number) => {
  const end = text.indexOf("*/", i + 2)
  return end < 0 ? text.length : end + 2
}

function stringEnd(text: string, i: number): number {
  const quote = text[i]
  for (i++; i < text.length; i++) {
    const c = text[i]
    if (c === quote) return i + 1
    if (c === "\n" || c === "\r") return i
    if (c === "\\") i += text.startsWith("\r\n", i + 1) ? 2 : 1
  }
  return i
}

function regexEnd(text: string, i: number): number {
  let inClass = false
  for (i++; i < text.length; i++) {
    const c = text[i]
    if (c === "\n" || c === "\r") return i
    if (c === "\\") i++
    else if (c === "[") inClass = true
    else if (c === "]") inClass = false
    else if (c === "/" && !inClass) return Math.max(matchAt(WORD, text, i + 1), i + 1)
  }
  return i
}

export function regions(d: Doc): Region[] {
  const key = `${d.script ? "s" : "d"}${d.text}`
  const hit = scans.find((x) => x.key === key)
  if (hit) return hit.regions
  const found = scan(d)
  scans.unshift({ key, regions: found })
  scans.length = Math.min(scans.length, 8)
  return found
}

const scans: { key: string; regions: Region[] }[] = []

interface Frame {
  start: number
  code: Region[]
  type?: Literal
  name?: Literal
}

function scan(d: Doc): Region[] {
  const text = d.text
  if (!d.script) return [{ source: text, map: Array.from({ length: text.length + 1 }, (_, i) => i) }]
  const out: Region[] = []
  const open: number[] = []
  const frames: Frame[] = []
  let prev = ";"
  let i = text.startsWith("#!") ? lineEnd(text, 0) : 0
  const atKey = (key: string, end: number) => {
    if (prev !== "{" && prev !== ",") return
    let j = skipTrivia(text, end)
    if (text[j] !== ":") return
    j = skipTrivia(text, j + 1)
    if (text[j] !== '"' && text[j] !== "'" && text[j] !== "`") return
    const r = literal(text, j)
    if (!r) return
    const frame = frames.at(-1)
    if (key === "code") {
      out.push(r)
      frame?.code.push(r)
    } else if (frame && (key === "type" || key === "name"))
      frame[key] = { value: r.source, start: j + 1, end: r.map[r.map.length - 1] as number }
  }
  const close = (end: number) => {
    const frame = frames.pop()
    if (!frame) return
    for (const r of frame.code) {
      if (frame.type) r.type = frame.type
      if (frame.name) r.name = frame.name
      r.object = { start: frame.start, end }
    }
  }
  const template = (i: number) => {
    for (; i < text.length; i++) {
      const c = text[i]
      if (c === "\\") i++
      else if (c === "`") {
        prev = "value"
        return i + 1
      } else if (c === "$" && text[i + 1] === "{") {
        open.push(0)
        prev = "("
        return i + 2
      }
    }
    return i
  }
  while (i < text.length) {
    const c = text[i] as string
    if (SPACE.test(c)) i++
    else if (text.startsWith("//", i)) i = lineEnd(text, i)
    else if (text.startsWith("/*", i)) i = blockEnd(text, i)
    else if (c === "`") i = template(i + 1)
    else if (c === '"' || c === "'") {
      const end = stringEnd(text, i)
      const quoted = text.slice(i + 1, end - 1)
      if (text[end - 1] === c && (quoted === "code" || quoted === "type" || quoted === "name")) atKey(quoted, end)
      prev = "value"
      i = end
    } else if (c === "/") {
      if (prev === "value" || prev === ")" || prev === "]") {
        prev = "/"
        i++
      } else {
        i = regexEnd(text, i)
        prev = "value"
      }
    } else if (c === "}" && open.at(-1) === 0) {
      open.pop()
      i = template(i + 1)
    } else if (matchAt(WORD, text, i) > 0) {
      const end = WORD.lastIndex
      const word = text.slice(i, end)
      if (word === "code" || word === "type" || word === "name") atKey(word, end)
      prev = BEFORE_REGEX.has(word) ? "(" : "value"
      i = end
    } else if (matchAt(NUMBER, text, i) > 0) {
      prev = "value"
      i = NUMBER.lastIndex
    } else {
      const depth = open.at(-1)
      if (depth !== undefined && (c === "{" || c === "}")) open[open.length - 1] = depth + (c === "{" ? 1 : -1)
      if (c === "{") frames.push({ start: i, code: [] })
      else if (c === "}") close(i + 1)
      prev = c
      i++
    }
  }
  while (frames.length) close(text.length)
  return out
}

let cached: { text: string; starts: number[] } | undefined
const lineStarts = (text: string): number[] => {
  if (cached?.text === text) return cached.starts
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 13 && text.charCodeAt(i + 1) === 10) i++
    if (c === 10 || c === 13) starts.push(i + 1)
  }
  cached = { text, starts }
  return starts
}

const lineOf = (starts: number[], offset: number) => {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if ((starts[mid] as number) <= offset) lo = mid
    else hi = mid - 1
  }
  return lo
}

export function positionAt(text: string, offset: number): Position {
  const starts = lineStarts(text)
  const line = lineOf(starts, offset)
  return { line, character: offset - (starts[line] as number) }
}

export function offsetAt(text: string, pos: Position): number {
  const starts = lineStarts(text)
  const start = starts[pos.line]
  if (start === undefined) return text.length
  const next = starts[pos.line + 1]
  const end = next === undefined ? text.length : next - (text.slice(next - 2, next) === "\r\n" ? 2 : 1)
  return Math.min(start + pos.character, end)
}

export const rangeOf = (d: Doc, r: Region, start: number, end: number): Range => ({
  start: positionAt(d.text, r.map[start] as number),
  end: positionAt(d.text, r.map[end] as number),
})
export function locate(d: Doc, pos: Position): { r: Region; off: number } | undefined {
  const target = offsetAt(d.text, pos)
  for (const r of regions(d)) {
    if (target < (r.map[0] as number) || target > (r.map[r.map.length - 1] as number)) continue
    return { r, off: r.map.findIndex((m) => m >= target) }
  }
}

const isIdent = (c: string | undefined) => !!c && /\w/.test(c)

export function wordAt(src: string, off: number) {
  let start = off
  let end = off
  while (isIdent(src[start - 1])) start--
  while (isIdent(src[end])) end++
  let dollar = start - 1
  if (src[dollar] === "#") dollar--
  if (src[dollar] === "!") dollar--
  return { start, end, word: src.slice(start, end), dollar: src[dollar] === "$" ? dollar : -1 }
}

export function enclosing(src: string, off: number): { name: string; index: number; argStart: number } | undefined {
  let depth = 0
  let index = 0
  let argStart = -1
  const escaped = new Uint8Array(off + 1)
  for (let i = 0; i < off; i++) if (src.charCodeAt(i) === 92) escaped[++i] = 1
  for (let i = off - 1; i >= 0; i--) {
    if (escaped[i]) continue
    const c = src[i]
    if (c === "]") depth++
    else if (c === "[" && depth) depth--
    else if (c === "[") {
      const m = /\$!?#?([A-Za-z_]\w*)$/.exec(src.slice(0, i))
      if (m) return { name: `$${m[1]}`, index, argStart: argStart < 0 ? i + 1 : argStart }
    } else if (c === ";" && !depth) {
      if (argStart < 0) argStart = i + 1
      index++
    }
  }
}

export const argAt = (fn: FunctionDef, index: number) => {
  const args = fn.args ?? []
  return args[Math.min(index, args.length - 1)]
}

const parses = new Map<string, { ast: Part[] } | { error: unknown }>()
let parsed = 0

export function parseSource(source: string): Part[] {
  let hit = parses.get(source)
  if (!hit) {
    try {
      hit = { ast: parse(source) }
    } catch (error) {
      hit = { error }
    }
    parses.set(source, hit)
    parsed += source.length
    for (const old of parses.keys()) {
      if (parses.size === 1 || (parses.size <= 32 && parsed <= 1 << 20)) break
      parses.delete(old)
      parsed -= old.length
    }
  }
  if ("error" in hit) throw hit.error
  return hit.ast
}

export const astOf = (source: string): Part[] | undefined => {
  try {
    return parseSource(source)
  } catch {
    return undefined
  }
}

export interface Layout {
  prefix: Span
  name: Span
  open?: number
  close?: number
  args: Span[]
}

export function layout(call: Call): Layout {
  const start = call.span.start
  const nameStart = start + 1 + (call.negated ? 1 : 0) + (call.silent ? 1 : 0)
  const nameEnd = nameStart + call.name.length - 1
  const prefix = { start, end: nameStart }
  const name = { start: nameStart, end: nameEnd }
  if (call.args === null) return { prefix, name, args: [] }
  const args: Span[] = []
  let at = nameEnd + 1
  for (const parts of call.args) {
    const end = parts.length ? (parts[parts.length - 1] as Part).span.end : at
    args.push({ start: at, end })
    at = end + 1
  }
  return { prefix, name, open: nameEnd, close: call.args.length ? at - 1 : nameEnd + 1, args }
}

export function walk(parts: readonly Part[], visit: (call: Call, parent: Call | undefined) => boolean | undefined) {
  const go = (list: readonly Part[], parent: Call | undefined) => {
    for (const p of list) if (p.kind === "call" && visit(p, parent) !== false) for (const a of p.args ?? []) go(a, p)
  }
  go(parts, undefined)
}

export const staticText = (parts: readonly Part[]): string | undefined =>
  parts.every((p) => p.kind === "text") ? parts.map((p) => (p.kind === "text" ? p.value : "")).join("") : undefined

export function callsAt(ast: readonly Part[], offset: number): Call[] {
  const out: Call[] = []
  walk(ast, (c) => {
    if (offset < c.span.start || offset > c.span.end) return false
    out.push(c)
    return true
  })
  return out
}

export function regionAt(d: Doc, target: number): { r: Region; off: number } | undefined {
  for (const r of regions(d)) {
    if (target < (r.map[0] as number) || target > (r.map[r.map.length - 1] as number)) continue
    return { r, off: r.map.findIndex((m) => m >= target) }
  }
}

export const verbatim = (d: Doc, r: Region, start: number, end: number) =>
  d.text.slice(r.map[start], r.map[end]) === r.source.slice(start, end)

export function encode(d: Doc, r: Region, text: string): string {
  if (!d.script) return text
  const quote = d.text[r.map[r.map.length - 1] as number]
  let out = text.replaceAll("\\", "\\\\")
  if (quote === "`") return out.replaceAll("`", "\\`").replaceAll("${", "\\${")
  out = out.replaceAll("\n", "\\n").replaceAll("\r", "\\r")
  return quote ? out.replaceAll(quote, `\\${quote}`) : out
}

export function distance(a: string, b: string, max = Number.POSITIVE_INFINITY): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let before: number[] = []
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let d = Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, (prev[j - 1] as number) + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d = Math.min(d, (before[j - 2] as number) + 1)
      cur[j] = d
      best = Math.min(best, d)
    }
    if (best > max) return max + 1
    before = prev
    prev = cur
  }
  return prev[b.length] as number
}

export function closest(word: string, candidates: Iterable<string>, limit = 3): string[] {
  if (word.length > 64) return []
  const lower = word.toLowerCase()
  const max = Math.max(1, Math.min(3, Math.floor(word.length / 3)))
  const scored: [string, number][] = []
  for (const c of candidates) {
    const d = c === word ? -1 : distance(lower, c.toLowerCase(), max)
    if (d >= 0 && d <= max) scored.push([c, d === 0 && c !== word ? 0 : d + 0.5])
  }
  return scored
    .sort((x, y) => x[1] - y[1] || x[0].localeCompare(y[0]))
    .slice(0, limit)
    .map(([c]) => c)
}

export interface Diagnostic {
  range: Range
  severity: 1 | 2 | 3 | 4
  source: "defeatscript"
  message: string
  code: string
  data?: Record<string, unknown>
  tags?: number[]
}

export const docRange = (d: Doc, start: number, end: number): Range => ({
  start: positionAt(d.text, start),
  end: positionAt(d.text, end),
})
