import {
  type Arg,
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

const isFunctionDef = (v: unknown): v is FunctionDef =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as FunctionDef).name === "string" &&
  (v as FunctionDef).name.startsWith("$") &&
  typeof (v as FunctionDef).run === "function"

/** The function lists a module's export offers: an extension or module, an array of functions, or one function. */
const sourcesOf = (name: string, value: unknown): Source[] => {
  if (Array.isArray(value)) {
    const fns = value.filter(isFunctionDef)
    return fns.length ? [{ name, functions: fns }] : []
  }
  if (isFunctionDef(value)) return [{ name, functions: [value] }]
  const list = (value as { functions?: unknown } | null)?.functions
  if (typeof value === "object" && value !== null && Array.isArray(list)) {
    const fns = list.filter(isFunctionDef)
    return fns.length ? [{ name: (value as { name?: string }).name ?? name, functions: fns }] : []
  }
  return []
}

/**
 * Adds functions to the registry the checker, completion and hover use; later ones replace earlier ones.
 * The list is settled first (one function per name, the last), then applied in one step, so a repeated
 * name never removes a built-in without putting something back. Returns how many names were set.
 */
export function useFunctions(...sources: Source[]): number {
  const latest = new Map<string, { fn: FunctionDef; module: string }>()
  for (const src of sources)
    for (const fn of src.functions) if (isFunctionDef(fn)) latest.set(fn.name, { fn, module: src.name ?? "extension" })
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

/** The file a package directory exports at `sub` ("." or "./x"), read from its package.json. */
async function entryOf(dir: string, sub: string): Promise<string> {
  const { existsSync, readFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const file = join(dir, "package.json")
  if (!existsSync(file)) return join(dir, sub === "." ? "index.js" : sub)
  const pkg = JSON.parse(readFileSync(file, "utf8")) as {
    name?: string
    exports?: unknown
    module?: string
    main?: string
  }
  const exp = pkg.exports
  if (exp === undefined) return join(dir, sub === "." ? (pkg.module ?? pkg.main ?? "index.js") : sub)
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
      for (const key of Object.keys(mod)) {
        try {
          const value = mod[key]
          if (key === "definitions" && typeof value === "function") sources.push(...sourcesOf(specifier, await value()))
          else sources.push(...sourcesOf(specifier, value))
        } catch (e) {
          broken.push(`${key}: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      if (!sources.length)
        throw new Error(broken.length ? `no usable export (${broken.join("; ")})` : "exports no DefeatScript functions")
      // everything from this module is applied together, after it has all been read
      useFunctions(...sources)
      loaded.push(specifier)
      if (broken.length) failed.push({ specifier, error: `some exports were skipped: ${broken.join("; ")}` })
    } catch (e) {
      failed.push({ specifier, error: e instanceof Error ? e.message : String(e) })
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

export function regions(d: Doc): Region[] {
  const text = d.text
  if (!d.script) return [{ source: text, map: Array.from({ length: text.length + 1 }, (_, i) => i) }]
  const out: Region[] = []
  const re = /(?:\bcode|"code"|'code')\s*:\s*(["'`])/g
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const quote = m[1]
    let i = re.lastIndex
    let source = ""
    const map: number[] = []
    while (i < text.length && text[i] !== quote) {
      if ((quote === "`" && text.startsWith("${", i)) || (quote !== "`" && text[i] === "\n")) break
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
      map.push(i)
      source += text[i]
      i++
    }
    re.lastIndex = i + 1
    if (text[i] !== quote) continue
    map.push(i)
    out.push({ source, map })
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
      else throw e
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
    return [...meta.values()].map(({ fn, module }) => ({
      label: fn.name,
      kind: 3,
      detail: signature(fn).label,
      documentation: fn.description,
      filterText: `$${flags}${fn.name.slice(1)}`,
      insertTextFormat: 2,
      textEdit: { range, newText: snippet(fn, flags) },
      labelDetails: { description: module },
    }))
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
