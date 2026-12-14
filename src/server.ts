import {
  Arg,
  type ArgKind,
  arg,
  builtinModules,
  check,
  DefeatError,
  type FunctionDef,
  parse,
  Registry,
  stdlib,
} from "@bydefeat/defeatscript"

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

interface Region {
  source: string
  map: number[]
}

const modules = [...stdlib, ...builtinModules]
export const registry = new Registry(...modules)
const meta = new Map<string, { fn: FunctionDef; module: string }>()
for (const m of modules) for (const fn of m.functions) meta.set(fn.name, { fn, module: m.name })

type Source = { name?: string; functions: FunctionDef[] }

/** What went wrong, for a log: anything can be thrown, even a value whose toString throws. */
const messageOf = (e: unknown): string => {
  try {
    return e instanceof Error ? String(e.message) : String(e)
  } catch {
    return "an error that cannot be shown"
  }
}

const KINDS = new Set<string>(Object.keys(arg))
const TIERS = new Set<unknown>(["safe", "unsafe", "admin"])
const NAME = /^\$[A-Za-z_][A-Za-z0-9_]*$/

/** What an export offers as a function: an object with a `$name`. Its shape is checked by copyDef. */
const looksLikeDef = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && typeof (v as { name?: unknown }).name === "string"
    ? (v as { name: string }).name.startsWith("$")
    : false

/**
 * A checked, frozen copy of a function an extension offers, or an error saying what is wrong with it. The
 * checker, completion and hover only ever see the copy: each property is read once, so a getter that throws
 * or changes its answer later, or an `args` that is not a list of arguments, cannot break them.
 */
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

/** Checked copies of the functions in list; what is wrong with the others is added to skipped. */
const defsOf = (list: unknown, skipped: string[]): FunctionDef[] => {
  const fns: FunctionDef[] = []
  for (const v of [...(list as unknown[])]) {
    let name = "a function"
    try {
      if (!looksLikeDef(v)) continue
      name = typeof v.name === "string" ? v.name : name
      fns.push(copyDef(v))
    } catch (e) {
      // a getter that throws says nothing of where it is
      const why = messageOf(e)
      skipped.push(why.startsWith(`${name}: `) ? why : `${name}: ${why}`)
    }
  }
  return fns
}

/**
 * The function lists a module's export offers: an extension or module, an array of functions, or one
 * function. A function with a bad shape is left out and said in skipped; one bad function never hides the
 * others.
 */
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

/**
 * Adds functions to the registry the checker, completion and hover use; later ones replace earlier ones.
 * Each is checked and copied first, and one with a bad shape is left out. The list is settled first (one
 * function per name, the last), then applied in one step, so a repeated name never removes a built-in
 * without putting something back. Returns how many names were set.
 */
export function useFunctions(...sources: Source[]): number {
  const latest = new Map<string, { fn: FunctionDef; module: string }>()
  for (const src of sources)
    for (const fn of defsOf(src.functions, [])) latest.set(fn.name, { fn, module: src.name ?? "extension" })
  registry.replace(...[...latest.values()].map((m) => m.fn))
  for (const [name, m] of latest) meta.set(name, m)
  return latest.size
}

const CONDITIONS = ["import", "node", "module", "default"]

/** The target of a package.json "exports" entry under the conditions import() uses. */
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

/**
 * The file a "main" (or "module") path names, found the way require() finds one, as import() does not: the
 * path itself, with .js, .mjs or .cjs added, or a folder's index file. `"main": "lib/index"` and `"main":
 * "lib"` are valid packages.
 */
async function fileOf(path: string): Promise<string | undefined> {
  const { stat } = await import("node:fs/promises")
  const { join } = await import("node:path")
  const candidates = [path, `${path}.js`, `${path}.mjs`, `${path}.cjs`, ...INDEX.map((x) => join(path, x))]
  for (const c of candidates) if ((await stat(c).catch(() => undefined))?.isFile()) return c
}

/** The file a package directory exports at `sub` ("." or "./x"), read from its package.json. */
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
    // no "exports": resolved like CommonJS, "module" first (the ESM build), then "main", then index.js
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

/**
 * Resolves a package from root as import() would, with the "import" condition: require.resolve only knows
 * "require" and "default", so it cannot find ESM-only packages.
 */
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

/**
 * Loads the functions of extensions (DefeatDB, DefeatCanvas, a bot's own module) so they are checked,
 * completed and documented like built-ins. Each entry is a package name or a path, resolved from root.
 *
 * From each module it takes every export that is an extension, a module or an array of functions. An
 * export named `definitions` that is a function is called to get one: packages whose extension is made by
 * a factory with side effects (opening a database) export it so tools get the functions without them.
 */
export async function loadExtensions(
  specifiers: string[],
  root: string,
): Promise<{ loaded: string[]; failed: { specifier: string; error: string }[] }> {
  const { createRequire } = await import("node:module")
  const { isAbsolute, resolve } = await import("node:path")
  const { pathToFileURL } = await import("node:url")
  const { stat } = await import("node:fs/promises")
  const require = createRequire(resolve(root, "package.json"))
  const loaded: string[] = []
  const failed: { specifier: string; error: string }[] = []
  for (const specifier of specifiers) {
    try {
      let path: string
      if (specifier.startsWith(".") || isAbsolute(specifier)) {
        path = resolve(root, specifier)
        // a folder is a package: its package.json says which file to load
        if ((await stat(path).catch(() => undefined))?.isDirectory()) path = await entryOf(path, ".")
      } else
        try {
          path = require.resolve(specifier)
        } catch {
          path = await resolveImport(specifier, root)
        }
      const mod = (await import(pathToFileURL(path).href)) as Record<string, unknown>
      const sources: Source[] = []
      const broken: string[] = []
      // one export that throws (a getter, a definitions() that needs config) must not hide the others
      // and neither must one function with a bad shape (args that are not a list): it is skipped and said
      for (const key of Object.keys(mod)) {
        const skipped: string[] = []
        try {
          const value = mod[key]
          const offered = key === "definitions" && typeof value === "function" ? await value() : value
          sources.push(...sourcesOf(specifier, offered, skipped))
        } catch (e) {
          skipped.push(messageOf(e))
        }
        for (const why of skipped) if (!broken.includes(`${key}: ${why}`)) broken.push(`${key}: ${why}`)
      }
      if (!sources.length)
        throw new Error(broken.length ? `no usable export (${broken.join("; ")})` : "exports no DefeatScript functions")
      // everything from this module is applied together, after it has all been read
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
// a "/" after these starts a regex; after a value (a name, a number, ")", "]") it divides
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

/** The cooked text of the string or template literal opening at `start` (its quote), or undefined. */
function literal(text: string, start: number): Region | undefined {
  const quote = text[start]
  let i = start + 1
  let source = ""
  const map: number[] = []
  while (i < text.length && text[i] !== quote) {
    // a template with ${} is only known at run time; a string ends at a line break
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
    // JavaScript reads a line break in a template as \n, whether the file has \r\n, \r or \n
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

/** The index after the whitespace and comments from i. */
function skipTrivia(text: string, i: number): number {
  for (;;) {
    if (SPACE.test(text[i] ?? "")) i++
    else if (text.startsWith("//", i)) i = lineEnd(text, i)
    else if (text.startsWith("/*", i)) i = blockEnd(text, i)
    else return i
  }
}

/** The index after re matched at i, or -1. */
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

/** The index after the string literal opening at i, or the line break it runs into. */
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

/** The index after the regex literal opening at i, or the line break it runs into. */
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

/**
 * The DefeatScript code of a document: all of a .ds file, or in TS/JS the string and template literals that
 * are the value of a `code` key in an object literal (`{ code: "..." }`, `{ name, "code": '...' }`). The
 * scan follows the JavaScript around them: comments, strings, regexes and whole template literals (with the
 * code in their `${}`) are skipped, so `code:` inside them, or `cond ? code : "..."`, is not a script.
 */
export function regions(d: Doc): Region[] {
  const text = d.text
  if (!d.script) return [{ source: text, map: Array.from({ length: text.length + 1 }, (_, i) => i) }]
  const out: Region[] = []
  // for each open ${ of a template, the { opened in it and not closed yet
  const open: number[] = []
  // the last token: a punctuation character, a keyword after which a regex may come, or "value"
  let prev = ";"
  let i = text.startsWith("#!") ? lineEnd(text, 0) : 0
  // a key preceded by { or , and followed by ':' and a literal: the literal is code
  const atKey = (end: number) => {
    if (prev !== "{" && prev !== ",") return
    let j = skipTrivia(text, end)
    if (text[j] !== ":") return
    j = skipTrivia(text, j + 1)
    if (text[j] !== '"' && text[j] !== "'" && text[j] !== "`") return
    const r = literal(text, j)
    if (r) out.push(r)
  }
  // the text of a template from i (after its ` or the } closing a ${), up to its end or its next ${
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
      if (end - i === 6 && text.startsWith(`${c}code${c}`, i)) atKey(end)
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
      if (word === "code") atKey(end)
      prev = BEFORE_REGEX.has(word) ? "(" : "value"
      i = end
    } else if (matchAt(NUMBER, text, i) > 0) {
      prev = "value"
      i = NUMBER.lastIndex
    } else {
      const depth = open.at(-1)
      if (depth !== undefined && (c === "{" || c === "}")) open[open.length - 1] = depth + (c === "{" ? 1 : -1)
      prev = c
      i++
    }
  }
  return out
}

// LSP line terminators are \n, \r\n and \r. The starts of the last text are kept: every diagnostic asks for
// two positions, and rebuilding the table each time made one pass quadratic in the file size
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

/** The line holding offset: the last line start at or before it. */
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

const rangeOf = (d: Doc, r: Region, start: number, end: number): Range => ({
  start: positionAt(d.text, r.map[start] as number),
  end: positionAt(d.text, r.map[end] as number),
})

export function diagnostics(d: Doc, allowUnsafe = false) {
  return regions(d).flatMap((r) => {
    let errors: DefeatError[]
    try {
      errors = check(parse(r.source), registry, r.source, { allowUnsafe })
    } catch (e) {
      // the parser recurses per nesting level: thousands of open $if[ overflow the stack, which must
      // still end in a diagnostic, or the editor keeps showing the previous ones
      if (e instanceof RangeError) errors = [new DefeatError("Code is nested too deeply to check")]
      else if (e instanceof DefeatError) errors = [e]
      // anything else is a bug, here or in a function's definition: said on the code rather than thrown, so
      // the other regions are still checked and the editor does not keep stale diagnostics
      else errors = [new DefeatError(`Could not check this code: ${messageOf(e)}`)]
    }
    return errors.map((e) => ({
      range: rangeOf(d, r, e.span?.start ?? 0, e.span?.end ?? r.source.length),
      // functions of extensions (DefeatDB, DefeatCanvas, a bot's own) are not in this registry: a warning
      severity: e.reason.startsWith("Unknown function") ? 2 : 1,
      source: "defeatscript",
      message: e.reason,
    }))
  })
}

const argLabel = (a: Arg) =>
  `${a.isRest ? "..." : ""}${a.kind === "enum" ? (a.values ?? []).join("|") : a.kind}${a.isOptional ? "?" : ""}`

export function signature(fn: FunctionDef): { label: string; params: [number, number][] } {
  const args = fn.args ?? []
  if (!args.length) return { label: fn.name, params: [] }
  let label = `${fn.name}[`
  const params: [number, number][] = []
  args.forEach((a, i) => {
    if (i) label += ";"
    params.push([label.length, label.length + argLabel(a).length])
    label += argLabel(a)
  })
  return { label: `${label}]`, params }
}

const snippet = (fn: FunctionDef, flags: string) => {
  const required = (fn.args ?? []).filter((a) => !a.isOptional)
  const body = required.map((a, i) =>
    a.kind === "enum" ? `\${${i + 1}|${(a.values ?? []).join(",")}|}` : `\${${i + 1}:${a.kind}}`,
  )
  return `\\$${flags}${fn.name.slice(1)}${body.length ? `[${body.join(";")}]` : ""}`
}

function locate(d: Doc, pos: Position): { r: Region; off: number } | undefined {
  const target = offsetAt(d.text, pos)
  for (const r of regions(d)) {
    if (target < (r.map[0] as number) || target > (r.map[r.map.length - 1] as number)) continue
    return { r, off: r.map.findIndex((m) => m >= target) }
  }
}

const isIdent = (c: string | undefined) => !!c && /\w/.test(c)

function wordAt(src: string, off: number) {
  let start = off
  let end = off
  while (isIdent(src[start - 1])) start--
  while (isIdent(src[end])) end++
  let dollar = start - 1
  if (src[dollar] === "#") dollar--
  if (src[dollar] === "!") dollar--
  return { start, end, word: src.slice(start, end), dollar: src[dollar] === "$" ? dollar : -1 }
}

function enclosing(src: string, off: number): { name: string; index: number; argStart: number } | undefined {
  let depth = 0
  let index = 0
  let argStart = -1
  for (let i = off - 1; i >= 0; i--) {
    let k = i
    while (src[k - 1] === "\\") k--
    if ((i - k) % 2) continue
    const c = src[i]
    if (c === "]") depth++
    else if (c === "[" && depth) depth--
    else if (c === "[") {
      const m = /\$[!#]{0,2}([A-Za-z_]\w*)$/.exec(src.slice(0, i))
      if (m) return { name: `$${m[1]}`, index, argStart: argStart < 0 ? i + 1 : argStart }
    } else if (c === ";" && !depth) {
      if (argStart < 0) argStart = i + 1
      index++
    }
  }
}

const argAt = (fn: FunctionDef, index: number) => {
  const args = fn.args ?? []
  return args[Math.min(index, args.length - 1)]
}

export function completion(d: Doc, pos: Position) {
  const at = locate(d, pos)
  if (!at) return []
  const { r, off } = at
  const w = wordAt(r.source, off)
  if (w.dollar >= 0) {
    const range = rangeOf(d, r, w.dollar, off)
    const flags = r.source.slice(w.dollar + 1, w.start)
    // one function whose item cannot be made is left out, not the whole list
    return [...meta.values()].flatMap(({ fn, module }) => {
      try {
        return [
          {
            label: fn.name,
            kind: 3,
            detail: signature(fn).label,
            documentation: fn.description,
            filterText: `$${flags}${fn.name.slice(1)}`,
            insertTextFormat: 2,
            textEdit: { range, newText: snippet(fn, flags) },
            labelDetails: { description: module },
          },
        ]
      } catch {
        return []
      }
    })
  }
  const call = enclosing(r.source, off)
  const spec = call && meta.get(call.name) && argAt((meta.get(call.name) as { fn: FunctionDef }).fn, call.index)
  if (!call || spec?.kind !== "enum") return []
  const range = rangeOf(d, r, call.argStart, off)
  return (spec.values ?? []).map((v) => ({ label: v, kind: 20, textEdit: { range, newText: v } }))
}

export function hover(d: Doc, pos: Position) {
  const at = locate(d, pos)
  if (!at) return null
  const w = wordAt(at.r.source, at.off)
  const entry = w.dollar >= 0 && meta.get(`$${w.word}`)
  if (!entry) return null
  const { fn, module } = entry
  const value = [
    `\`\`\`defeatscript\n${signature(fn).label}\n\`\`\``,
    fn.description,
    `Tier: ${fn.tier ?? "safe"} · Module: ${module}`,
  ]
    .filter(Boolean)
    .join("\n\n")
  return { contents: { kind: "markdown", value }, range: rangeOf(d, at.r, w.dollar, w.end) }
}

export function signatureHelp(d: Doc, pos: Position) {
  const at = locate(d, pos)
  const call = at && enclosing(at.r.source, at.off)
  const entry = call && meta.get(call.name)
  if (!call || !entry) return null
  const { label, params } = signature(entry.fn)
  return {
    signatures: [{ label, documentation: entry.fn.description, parameters: params.map((p) => ({ label: p })) }],
    activeSignature: 0,
    activeParameter: Math.min(call.index, Math.max(params.length - 1, 0)),
  }
}

export function definition(d: Doc, pos: Position) {
  const at = locate(d, pos)
  if (!at) return null
  const { word } = wordAt(at.r.source, at.off)
  if (!word) return null
  const re = new RegExp(String.raw`\$(?:fn|localFunction)\[\s*(${word})\s*[;\]]`)
  for (const r of regions(d)) {
    const m = re.exec(r.source)
    if (!m) continue
    const start = m.index + m[0].indexOf(word, m[0].indexOf("["))
    return { uri: d.uri, range: rangeOf(d, r, start, start + word.length) }
  }
  return null
}
