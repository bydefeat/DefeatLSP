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
  const re = /\bcode\s*:\s*(["'`])/g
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

const lineStarts = (text: string) => {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

export function positionAt(text: string, offset: number): Position {
  const starts = lineStarts(text)
  let line = starts.length - 1
  while ((starts[line] as number) > offset) line--
  return { line, character: offset - (starts[line] as number) }
}

export function offsetAt(text: string, pos: Position): number {
  const starts = lineStarts(text)
  const start = starts[pos.line]
  if (start === undefined) return text.length
  const next = starts[pos.line + 1]
  const end = next === undefined ? text.length : next - (text[next - 2] === "\r" ? 2 : 1)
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
      if (!(e instanceof DefeatError)) throw e
      errors = [e]
    }
    return errors.map((e) => ({
      range: rangeOf(d, r, e.span?.start ?? 0, e.span?.end ?? r.source.length),
      severity: 1,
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
