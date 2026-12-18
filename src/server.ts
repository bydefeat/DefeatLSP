import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { type Arg, check, DefeatError, type FunctionDef } from "@bydefeat/defeatscript"
import {
  argAt,
  astOf,
  type Diagnostic,
  type Doc,
  enclosing,
  encode,
  layout,
  locate,
  messageOf,
  meta,
  type Position,
  parseSource,
  type Range,
  type Region,
  rangeOf,
  regions,
  registry,
  walk,
  wordAt,
} from "./base"
import { eventCompletion, eventDiagnostics, eventHover, syntaxHover, variableDiagnostics } from "./features"

export * from "./base"
export * from "./features"

export function classify(e: DefeatError): { code: string; data?: Record<string, unknown> } {
  const found = byMessage(e.reason)
  const code: unknown = (e as { code?: unknown }).code
  return typeof code === "string" && code !== found.code ? { code } : found
}

function byMessage(reason: string): { code: string; data?: Record<string, unknown> } {
  const unknown = /^Unknown function (\$\w+)/.exec(reason)
  if (unknown) return { code: "unknown-function", data: { name: unknown[1] } }
  if (reason.startsWith("Unclosed [")) return { code: "unclosed-bracket" }
  const unsafe = /^(\$\w+) is unsafe and disabled/.exec(reason)
  if (unsafe) return { code: "unsafe", data: { name: unsafe[1] } }
  const admin = /^(\$\w+) acts on the whole bot/.exec(reason)
  if (admin) return { code: "admin", data: { name: admin[1] } }
  const arity = /^(\$\w+) expects at (least|most) (\d+) argument/.exec(reason)
  if (arity)
    return { code: "arity", data: { name: arity[1], [arity[2] === "least" ? "min" : "max"]: Number(arity[3]) } }
  const type = /^(\$\w+) expects a (\w+) for argument (\d+)/.exec(reason)
  if (type) return { code: "arg-type", data: { name: type[1], kind: type[2], index: Number(type[3]) - 1 } }
  const choice = /^(\$\w+) expects one of .* for argument (\d+), got/.exec(reason)
  if (choice) {
    const name = choice[1] as string
    const index = Number(choice[2]) - 1
    const def = registry.get(name)
    return { code: "unknown-enum", data: { name, index, values: (def && argAt(def, index)?.values) ?? [] } }
  }
  if (/nested/.test(reason)) return { code: "nesting" }
  if (reason.startsWith("Could not check")) return { code: "internal" }
  return { code: "syntax" }
}

export interface DiagnosticOptions {
  variables?: boolean
}

export function diagnostics(d: Doc, allowUnsafe = false, options: DiagnosticOptions = {}): Diagnostic[] {
  const found = regions(d).flatMap((r) => {
    let errors: DefeatError[]
    try {
      errors = check(parseSource(r.source), registry, r.source, { allowUnsafe })
    } catch (e) {
      if (e instanceof RangeError) errors = [new DefeatError("Code is nested too deeply to check")]
      else if (e instanceof DefeatError) errors = [e]
      else errors = [new DefeatError(`Could not check this code: ${messageOf(e)}`)]
    }
    return errors.map((e): Diagnostic => {
      const { code, data } = classify(e)
      return {
        range: rangeOf(d, r, e.span?.start ?? 0, e.span?.end ?? r.source.length),
        severity: code === "unknown-function" ? 2 : 1,
        source: "defeatscript",
        message: e.reason,
        code,
        ...(data ? { data } : {}),
      }
    })
  })
  found.push(...eventDiagnostics(d))
  if (options.variables !== false) found.push(...variableDiagnostics(d))
  return found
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

const snippetText = (s: string) => s.replace(/[\\$}]/g, "\\$&")
const snippetChoice = (s: string) => s.replace(/[\\,|]/g, "\\$&")

const snippet = (fn: FunctionDef, flags: string, js: (s: string) => string) => {
  const required = (fn.args ?? []).filter((a) => !a.isOptional)
  const body = required.map((a, i) =>
    a.kind === "enum"
      ? `\${${i + 1}|${(a.values ?? []).map((v) => snippetChoice(js(v))).join(",")}|}`
      : `\${${i + 1}:${a.kind}}`,
  )
  return `${snippetText(js(`$${flags}${fn.name.slice(1)}`))}${body.length ? `[${body.join(";")}]` : ""}`
}

export function completion(d: Doc, pos: Position) {
  const events = eventCompletion(d, pos)
  if (events) return events
  const at = locate(d, pos)
  if (!at) return []
  const { r, off } = at
  const w = wordAt(r.source, off)
  if (w.dollar >= 0) {
    const range = rangeOf(d, r, w.dollar, off)
    const flags = r.source.slice(w.dollar + 1, w.start)
    const js = (s: string) => encode(d, r, s)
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
            textEdit: { range, newText: snippet(fn, flags, js) },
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
  if (!call || (spec?.kind !== "enum" && spec?.kind !== "bool")) return []
  const range = rangeOf(d, r, call.argStart, off)
  if (spec.kind === "bool")
    return ["true", "false"].map((v) => ({ label: v, kind: 12, textEdit: { range, newText: v } }))
  return (spec.values ?? []).map((v) => ({ label: v, kind: 20, textEdit: { range, newText: encode(d, r, v) } }))
}

export function hover(d: Doc, pos: Position) {
  const at = locate(d, pos)
  if (!at) return eventHover(d, pos)
  const w = wordAt(at.r.source, at.off)
  const entry = w.dollar >= 0 && meta.get(`$${w.word}`)
  if (!entry) return syntaxHover(d, pos)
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

const PARAM = /^\s*(?:\.\.\.)?([\p{ID_Start}$_][\p{ID_Continue}$]*)\s*(?:=[\s\S]*)?$/u
const paramNames = new WeakMap<FunctionDef, (string | undefined)[]>()

export function argNames(fn: FunctionDef): (string | undefined)[] {
  let names = paramNames.get(fn)
  if (!names) {
    const head =
      /^\s*(?:async\b\s*)?(?:function\b\s*\*?\s*)?(?:[\p{ID_Start}$_][\p{ID_Continue}$]*\s*)?\(([^)]*)\)/u.exec(
        Function.prototype.toString.call(fn.run),
      )
    names = (head?.[1]?.split(",") ?? [])
      .slice(1)
      .map((p) => PARAM.exec(p)?.[1])
      .map((n) => (n && n.length > 1 ? n : undefined))
    paramNames.set(fn, names)
  }
  return names
}

export function inlayHints(d: Doc, range?: Range) {
  const hints: { position: Position; label: string; kind: 2; paddingRight: true }[] = []
  for (const r of regions(d)) {
    const ast = astOf(r.source)
    if (!ast) continue
    walk(ast, (call) => {
      const fn = meta.get(call.name)?.fn
      if (fn?.ignoreArgs) return false
      const args = fn?.args ?? []
      if (!fn || args.length < 2 || !call.args) return true
      const names = argNames(fn)
      layout(call).args.forEach((span, i) => {
        const name = i < args.length ? names[i] : undefined
        const text = r.source.slice(span.start, span.end).trim()
        if (!name || !text || text === name) return
        const position = rangeOf(d, r, span.start, span.start).start
        if (range && (position.line < range.start.line || position.line > range.end.line)) return
        hints.push({ position, label: `${name}:`, kind: 2, paddingRight: true })
      })
      return true
    })
  }
  return hints
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export function extensionLocation(name: string, file: string) {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  const m = new RegExp(String.raw`["']?name["']?\s*:\s*(["'\x60])${escapeRegExp(name)}\1`).exec(text)
  let range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
  if (m) {
    const at = m.index + m[0].length - name.length - 1
    const before = text.slice(0, at)
    const line = before.split(/\r\n|\r|\n/).length - 1
    const character = at - Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) - 1
    range = { start: { line, character }, end: { line, character: character + name.length } }
  }
  return { uri: pathToFileURL(file).href, range }
}

export function definition(d: Doc, pos: Position) {
  const at = locate(d, pos)
  if (!at) return null
  const { word, dollar } = wordAt(at.r.source, at.off)
  if (!word) return null
  const file = dollar >= 0 ? meta.get(`$${word}`)?.file : undefined
  if (file) return extensionLocation(`$${word}`, file) ?? null
  const re = new RegExp(String.raw`\$(?:fn|localFunction)\[\s*(${word})\s*[;\]]`)
  for (const r of regions(d) as Region[]) {
    const m = re.exec(r.source)
    if (!m) continue
    const start = m.index + m[0].indexOf(word, m[0].indexOf("["))
    return { uri: d.uri, range: rangeOf(d, r, start, start + word.length) }
  }
  return null
}

export interface FunctionInfo {
  name: string
  description?: string
  module: string
  tier?: "safe" | "unsafe" | "admin"
  args: { kind: string; optional?: boolean; rest?: boolean; values?: string[] }[]
}

export function functionList(): FunctionInfo[] {
  return [...meta.values()].map(({ fn, module }) => ({
    name: fn.name,
    ...(fn.description ? { description: fn.description } : {}),
    module,
    ...(fn.tier ? { tier: fn.tier } : {}),
    args: (fn.args ?? []).map((a) => ({
      kind: a.kind,
      ...(a.isOptional ? { optional: true } : {}),
      ...(a.isRest ? { rest: true } : {}),
      ...(a.values ? { values: [...a.values] } : {}),
    })),
  }))
}
