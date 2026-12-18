import { type Call, type Expr, events, type FunctionDef, type Part, parse, parseExpr } from "@bydefeat/defeatscript"
import {
  argAt,
  astOf,
  callsAt,
  closest,
  type Diagnostic,
  type Doc,
  docRange,
  encode,
  type Layout,
  type Literal,
  layout,
  locate,
  meta,
  offsetAt,
  type Position,
  type Range,
  type Region,
  rangeOf,
  regionAt,
  regions,
  registry,
  type Span,
  staticText,
  verbatim,
  walk,
} from "./base"

const builtin = (name: string, set: ReadonlySet<string>) => set.has(name) && meta.get(name)?.builtin === true

const VAR_SET = new Set(["$let"])
const VAR_UPDATE = new Set(["$letSum", "$letSub", "$letMulti", "$letDivide"])
const VAR_READ = new Set(["$get", "$has", "$delete", "$env"])
const VAR_NEEDS = new Set(["$get"])
const VARS = new Set([...VAR_SET, ...VAR_UPDATE, ...VAR_READ])
const IMPLICIT = new Set(["result", "cooldown"])
const LOCAL_DEF = new Set(["$fn", "$localFunction"])
const LOCAL_CALL = new Set(["$call", "$callLocalFunction"])
const COMMENT = new Set(["$c"])
const CONDITION_KINDS = new Set(["expr", "lazyExpr"])

const trimmed = (src: string, s: Span): Span => {
  let { start, end } = s
  while (start < end && /\s/.test(src[start] as string)) start++
  while (end > start && /\s/.test(src[end - 1] as string)) end--
  return { start, end }
}

function nameArg(src: string, call: Call, l: Layout, index = 0): { name: string; span: Span } | undefined {
  const parts = call.args?.[index]
  const span = l.args[index]
  if (!parts || !span) return undefined
  const text = staticText(parts)
  if (text === undefined) return undefined
  const t = trimmed(src, span)
  const name = src.slice(t.start, t.end)
  return name && name === text.trim() && !/[\s$]/.test(name) ? { name, span: t } : undefined
}

const defOf = (name: string): FunctionDef | undefined => registry.get(name)

interface VarUse {
  r: Region
  call: Call
  name: string
  span: Span
  role: "set" | "update" | "read"
}

interface VarInfo {
  uses: VarUse[]
  mentions: Set<string>
  dynamicRead: boolean
  dynamicSet: boolean
  hosted: Span[]
}

const LAZY_KINDS = new Set(["lazy", "lazyExpr"])

function variables(r: Region): VarInfo | undefined {
  const ast = astOf(r.source)
  if (!ast) return undefined
  const info: VarInfo = { uses: [], mentions: new Set(), dynamicRead: false, dynamicSet: false, hosted: [] }
  walk(ast, (call) => {
    const def = defOf(call.name)
    if (def?.ignoreArgs) return false
    const args = call.args ?? []
    if (def && !meta.get(call.name)?.builtin) {
      const l = layout(call)
      args.forEach((_, i) => {
        const span = l.args[i]
        if (span && LAZY_KINDS.has(argAt(def, i)?.kind ?? "")) info.hosted.push(span)
      })
    }
    const isVar = builtin(call.name, VARS)
    if (isVar && args.length) {
      const l = layout(call)
      const found = nameArg(r.source, call, l)
      const role = VAR_SET.has(call.name) ? "set" : VAR_UPDATE.has(call.name) ? "update" : "read"
      if (found) info.uses.push({ r, call, ...found, role })
      else if (role === "read") info.dynamicRead = true
      else info.dynamicSet = info.dynamicRead = true
    }
    args.forEach((parts, i) => {
      if (isVar && i === 0) return
      const text = staticText(parts)?.trim()
      if (text) info.mentions.add(text)
    })
    return true
  })
  return info
}

export const variableDiagnostics = (d: Doc): Diagnostic[] => regions(d).flatMap((r) => regionVariables(d, r))

function regionVariables(d: Doc, r: Region): Diagnostic[] {
  const info = variables(r)
  if (!info) return []
  const out: Diagnostic[] = []
  const written = new Set(info.uses.filter((u) => u.role !== "read").map((u) => u.name))
  const read = new Set(info.uses.filter((u) => u.role !== "set").map((u) => u.name))
  for (const u of info.uses) {
    if (u.role === "set" && !info.dynamicRead && !read.has(u.name) && !info.mentions.has(u.name))
      out.push({
        range: rangeOf(d, u.r, u.span.start, u.span.end),
        severity: 4,
        tags: [1],
        source: "defeatscript",
        code: "unused-variable",
        message: `Variable "${u.name}" is set but never read`,
        data: { name: u.name },
      })
    else if (
      VAR_NEEDS.has(u.call.name) &&
      !info.dynamicSet &&
      !written.has(u.name) &&
      !info.mentions.has(u.name) &&
      !IMPLICIT.has(u.name) &&
      !info.hosted.some((s) => s.start <= u.span.start && u.span.end <= s.end)
    )
      out.push({
        range: rangeOf(d, u.r, u.span.start, u.span.end),
        severity: 2,
        source: "defeatscript",
        code: "undefined-variable",
        message: `Variable "${u.name}" is never set in this script`,
        data: { name: u.name },
      })
  }
  return out
}

const SLASH_TYPES: Record<string, string> = {
  global: "Slash command registered globally (the default).",
  guild: "Slash command registered per guild, with `$registerGuildApplicationCommands`.",
  all: "Slash command registered both globally and per guild.",
}

export const eventNames = (): string[] => Object.keys(events)

const INTENTS: [string, number][] = [
  ["Guilds", 1 << 0],
  ["GuildMembers", 1 << 1],
  ["GuildModeration", 1 << 2],
  ["GuildExpressions", 1 << 3],
  ["GuildIntegrations", 1 << 4],
  ["GuildWebhooks", 1 << 5],
  ["GuildInvites", 1 << 6],
  ["GuildVoiceStates", 1 << 7],
  ["GuildPresences", 1 << 8],
  ["GuildMessages", 1 << 9],
  ["GuildMessageReactions", 1 << 10],
  ["GuildMessageTyping", 1 << 11],
  ["DirectMessages", 1 << 12],
  ["DirectMessageReactions", 1 << 13],
  ["DirectMessageTyping", 1 << 14],
  ["MessageContent", 1 << 15],
  ["GuildScheduledEvents", 1 << 16],
  ["AutoModerationConfiguration", 1 << 20],
  ["AutoModerationExecution", 1 << 21],
  ["GuildMessagePolls", 1 << 24],
  ["DirectMessagePolls", 1 << 25],
]

export const intentNames = (bits: number): string[] => INTENTS.filter(([, b]) => bits & b).map(([n]) => n)

const eventInfo = (name: string): { dispatch: string | null; intents: number } | undefined =>
  Object.hasOwn(events, name)
    ? (events as Record<string, { dispatch: string | null; intents: number }>)[name]
    : undefined

export function describeEvent(name: string): string | undefined {
  if (Object.hasOwn(SLASH_TYPES, name)) return `**${name}**\n\n${SLASH_TYPES[name]}`
  const e = eventInfo(name)
  if (!e) return undefined
  const intents = intentNames(e.intents)
  return [
    `**${name}** event`,
    e.dispatch ? `Gateway dispatch: \`${e.dispatch}\`` : "Emitted by the client itself, not a gateway dispatch.",
    intents.length
      ? `Intents (requested for you): ${intents.map((x) => `\`${x}\``).join(", ")}`
      : "Needs no gateway intent.",
  ].join("\n\n")
}

const typeLiterals = (d: Doc): Literal[] => {
  if (!d.script) return []
  const seen = new Map<number, Literal>()
  for (const r of regions(d)) if (r.type) seen.set(r.type.start, r.type)
  return [...seen.values()]
}

export function eventDiagnostics(d: Doc): Diagnostic[] {
  return typeLiterals(d).flatMap((t) => {
    if (eventInfo(t.value) || Object.hasOwn(SLASH_TYPES, t.value)) return []
    const suggestions = closest(t.value, [...eventNames(), ...Object.keys(SLASH_TYPES)])
    return [
      {
        range: docRange(d, t.start, t.end),
        severity: 2 as const,
        source: "defeatscript" as const,
        code: "unknown-event",
        message: `Unknown event "${t.value}"${suggestions[0] ? `, did you mean ${suggestions[0]}?` : ""}`,
        data: { value: t.value, suggestions },
      },
    ]
  })
}

const typeLiteralAt = (d: Doc, pos: Position): Literal | undefined => {
  const off = offsetAt(d.text, pos)
  return typeLiterals(d).find((t) => off >= t.start && off <= t.end)
}

export function eventHover(d: Doc, pos: Position) {
  const t = typeLiteralAt(d, pos)
  const value = t && describeEvent(t.value)
  return t && value ? { contents: { kind: "markdown", value }, range: docRange(d, t.start, t.end) } : null
}

export function eventCompletion(d: Doc, pos: Position) {
  const t = typeLiteralAt(d, pos)
  if (!t) return undefined
  const range = docRange(d, t.start, t.end)
  const names = [...eventNames(), ...Object.keys(SLASH_TYPES)]
  return names.map((name) => ({
    label: name,
    kind: 23,
    detail: eventInfo(name)?.dispatch ?? (Object.hasOwn(SLASH_TYPES, name) ? "slash command" : "client event"),
    documentation: { kind: "markdown", value: describeEvent(name) ?? "" },
    textEdit: { range, newText: name },
  }))
}

const FLAGS: Record<string, string> = {
  "!": "`$!fn[...]`: runs the call but outputs nothing.",
  "#": "`$#fn[...]`: if the call fails, stops the command quietly instead of reporting the error.",
}

const OPERATORS: Record<string, string> = {
  "==": "`==` equal. A number equals a text that spells the same number (`1.50 == 1.5`); other values compare as text.",
  "!=": "`!=` not equal: the opposite of `==`.",
  "<": "`<` less than, comparing as numbers.",
  "<=": "`<=` less than or equal, comparing as numbers.",
  ">": "`>` greater than, comparing as numbers.",
  ">=": "`>=` greater than or equal, comparing as numbers.",
  "&&": "`&&` and: true when both sides are. Binds tighter than `||`.",
  "||": "`||` or: true when either side is.",
  "!": "`!` not: true when the condition after it is false.",
}

interface OpToken {
  op: string
  start: number
  end: number
}

function conditionParts(src: string, parts: Part[]): { ops: OpToken[]; operands: (Expr & { kind: "operand" })[] } {
  const ops: OpToken[] = []
  const operands: (Expr & { kind: "operand" })[] = []
  let expr: Expr
  try {
    expr = parseExpr(parts)
  } catch {
    return { ops, operands }
  }
  const visit = (e: Expr) => {
    if (e.kind === "operand") operands.push(e)
    else if (e.kind === "unary") {
      ops.push({ op: "!", start: e.span.start, end: e.span.start + 1 })
      visit(e.operand)
    } else {
      const at = src.indexOf(e.op, e.left.span.end)
      if (at >= 0 && at < e.right.span.start) ops.push({ op: e.op, start: at, end: at + e.op.length })
      visit(e.left)
      visit(e.right)
    }
  }
  visit(expr)
  return { ops, operands }
}

const argIndexAt = (l: Layout, off: number) => l.args.findIndex((s) => off >= s.start && off <= s.end)

export function syntaxHover(d: Doc, pos: Position) {
  const at = locate(d, pos)
  const ast = at && astOf(at.r.source)
  if (!at || !ast) return null
  const { r, off } = at
  const call = callsAt(ast, off).at(-1)
  if (!call) return null
  const l = layout(call)
  const flag = r.source[off]
  if (off > l.prefix.start && off < l.prefix.end && flag && FLAGS[flag])
    return { contents: { kind: "markdown", value: FLAGS[flag] }, range: rangeOf(d, r, off, off + 1) }
  const def = defOf(call.name)
  const i = argIndexAt(l, off)
  const spec = def && i >= 0 ? argAt(def, i) : undefined
  if (!spec || !CONDITION_KINDS.has(spec.kind) || def?.ignoreArgs) return null
  const op = conditionParts(r.source, call.args?.[i] ?? []).ops.find((o) => off >= o.start && off < o.end)
  const value = op && OPERATORS[op.op]
  return op && value ? { contents: { kind: "markdown", value }, range: rangeOf(d, r, op.start, op.end) } : null
}

export interface FoldingRange {
  startLine: number
  endLine: number
  kind?: "comment" | "region"
}

export function foldingRanges(d: Doc): FoldingRange[] {
  const out: FoldingRange[] = []
  const starts = new Set<number>()
  for (const r of regions(d)) {
    const ast = astOf(r.source)
    if (!ast) continue
    walk(ast, (call) => {
      const l = layout(call)
      if (l.close === undefined) return true
      const start = rangeOf(d, r, call.span.start, l.close)
      const closeAt = r.map[l.close] as number
      const lineStart = closeAt - start.end.character
      const alone = d.text.slice(lineStart, closeAt).trim() === ""
      const endLine = start.end.line - (alone ? 1 : 0)
      if (endLine > start.start.line && !starts.has(start.start.line)) {
        starts.add(start.start.line)
        out.push({
          startLine: start.start.line,
          endLine,
          ...(builtin(call.name, COMMENT) ? { kind: "comment" as const } : {}),
        })
      }
      return !defOf(call.name)?.ignoreArgs
    })
  }
  return out
}

export const tokenTypes = [
  "function",
  "variable",
  "number",
  "operator",
  "comment",
  "string",
  "keyword",
  "parameter",
  "event",
]
export const tokenModifiers = ["unknown", "unsafe", "deprecated", "declaration", "defaultLibrary"]
const T = Object.fromEntries(tokenTypes.map((t, i) => [t, i])) as Record<string, number>
const M = Object.fromEntries(tokenModifiers.map((m, i) => [m, 1 << i])) as Record<string, number>

interface Token {
  start: number
  end: number
  type: number
  mods: number
}

const NUMERIC = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i

function functionMods(name: string): number {
  const m = meta.get(name)
  const def = defOf(name)
  if (!def) return M.unknown as number
  let mods = 0
  if (def.tier === "unsafe" || def.tier === "admin") mods |= M.unsafe as number
  if (/^\s*(@?deprecated)\b/i.test(def.description ?? "")) mods |= M.deprecated as number
  if (m?.builtin) mods |= M.defaultLibrary as number
  return mods
}

function regionTokens(r: Region, push: (s: number, e: number, type: string, mods?: number) => void) {
  const src = r.source
  const ast = astOf(src)
  if (!ast) return
  const literal = (span: Span) => {
    const t = trimmed(src, span)
    const text = src.slice(t.start, t.end)
    if (NUMERIC.test(text)) push(t.start, t.end, "number")
    else if (text === "true" || text === "false") push(t.start, t.end, "keyword")
  }
  walk(ast, (call) => {
    const l = layout(call)
    const def = defOf(call.name)
    if (builtin(call.name, COMMENT)) {
      push(call.span.start, call.span.end, "comment")
      return false
    }
    const mods = functionMods(call.name)
    if (call.negated || call.silent) {
      push(l.prefix.start, l.prefix.end, "keyword")
      push(l.name.start, l.name.end, "function", mods)
    } else push(l.prefix.start, l.name.end, "function", mods)
    if (!def || def.ignoreArgs) return !def
    const args = call.args ?? []
    args.forEach((parts, i) => {
      const span = l.args[i] as Span
      if (i === 0 && builtin(call.name, VARS)) {
        const n = nameArg(src, call, l)
        if (n) push(n.span.start, n.span.end, "variable", builtin(call.name, VAR_SET) ? M.declaration : 0)
        return
      }
      const local = builtin(call.name, LOCAL_DEF) ? "def" : builtin(call.name, LOCAL_CALL) ? "call" : undefined
      if (local && (i === 0 || (local === "def" && i >= 2))) {
        const n = nameArg(src, call, l, i)
        if (n) push(n.span.start, n.span.end, i === 0 ? "function" : "parameter", local === "def" ? M.declaration : 0)
        return
      }
      const spec = argAt(def, i)
      if (spec && CONDITION_KINDS.has(spec.kind)) {
        const { ops, operands } = conditionParts(src, parts)
        for (const o of ops) push(o.start, o.end, "operator")
        for (const e of operands)
          if (e.parts.every((p) => p.kind === "text")) {
            if (e.quoted) push(e.span.start, e.span.end, "string")
            else literal(e.span)
          }
      } else if (staticText(parts) !== undefined) literal(span)
    })
    return true
  })
}

export function semanticTokens(d: Doc, range?: Range): { data: number[] } {
  const tokens: Token[] = []
  for (const r of regions(d))
    regionTokens(r, (s, e, type, mods = 0) => {
      if (e > s) tokens.push({ start: r.map[s] as number, end: r.map[e] as number, type: T[type] as number, mods })
    })
  for (const t of typeLiterals(d))
    if (t.end > t.start) tokens.push({ start: t.start, end: t.end, type: T.event as number, mods: 0 })
  tokens.sort((a, b) => a.start - b.start || b.end - a.end)
  const data: number[] = []
  let line = 0
  let char = 0
  let last = -1
  const emit = (l: number, c: number, length: number, t: Token) => {
    if (range && (l < range.start.line || l > range.end.line)) return
    data.push(l - line, l === line ? c - char : c, length, t.type, t.mods)
    line = l
    char = c
  }
  for (const t of tokens) {
    if (t.start < last) continue
    last = t.end
    const a = docRange(d, t.start, t.end)
    for (let l = a.start.line; l <= a.end.line; l++) {
      const from = l === a.start.line ? a.start.character : 0
      const to =
        l === a.end.line
          ? a.end.character
          : offsetAt(d.text, { line: l, character: 1e9 }) - offsetAt(d.text, { line: l, character: 0 })
      if (to > from) emit(l, from, to - from, t)
    }
  }
  return { data }
}

const NAMED_COLORS: Record<string, number> = {
  Default: 0x000000,
  White: 0xffffff,
  Aqua: 0x1abc9c,
  Green: 0x57f287,
  Blue: 0x3498db,
  Yellow: 0xfee75c,
  Purple: 0x9b59b6,
  LuminousVividPink: 0xe91e63,
  Fuchsia: 0xeb459e,
  Gold: 0xf1c40f,
  Orange: 0xe67e22,
  Red: 0xed4245,
  Grey: 0x95a5a6,
  Navy: 0x34495e,
  DarkAqua: 0x11806a,
  DarkGreen: 0x1f8b4c,
  DarkBlue: 0x206694,
  DarkPurple: 0x71368a,
  DarkVividPink: 0xad1457,
  DarkGold: 0xc27c0e,
  DarkOrange: 0xa84300,
  DarkRed: 0x992d22,
  DarkGrey: 0x979c9f,
  DarkerGrey: 0x7f8c8d,
  LightGrey: 0xbcc0c0,
  DarkNavy: 0x2c3e50,
  Blurple: 0x5865f2,
  Greyple: 0x99aab5,
  DarkButNotBlack: 0x2c2f33,
  NotQuiteBlack: 0x23272a,
}

const HEX = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i

export function parseColor(text: string): number | undefined {
  const t = text.trim()
  const named = Object.entries(NAMED_COLORS).find(([k]) => k.toLowerCase() === t.toLowerCase())
  if (named) return named[1]
  if (/^#?[0-9a-f]{6}$/i.test(t)) return Number.parseInt(t.replace("#", ""), 16)
  if (/^#?[0-9a-f]{3}$/i.test(t)) return Number.parseInt([...t.replace("#", "")].map((c) => c + c).join(""), 16)
  if (/^\d+$/.test(t) && Number(t) <= 0xffffff) return Number(t)
  return undefined
}

const COLOR_ARGS: Record<string, number[]> = {
  $color: [0],
  $addContainer: [1],
  $addRole: [2],
  $editRole: [3],
  $editRoleColors: [2, 3, 4],
}

const colorArg = (name: string, i: number) =>
  Object.hasOwn(COLOR_ARGS, name) &&
  COLOR_ARGS[name]?.includes(i) &&
  meta.get(name)?.builtin === true &&
  argAt(meta.get(name)?.fn as FunctionDef, i)?.kind === "string"

export interface ColorInformation {
  range: Range
  color: { red: number; green: number; blue: number; alpha: number }
}

export function documentColors(d: Doc): ColorInformation[] {
  const out: ColorInformation[] = []
  for (const r of regions(d)) {
    const ast = astOf(r.source)
    if (!ast) continue
    walk(ast, (call) => {
      if (defOf(call.name)?.ignoreArgs) return false
      const l = layout(call)
      ;(call.args ?? []).forEach((parts, i) => {
        const text = staticText(parts)
        const span = l.args[i]
        if (text === undefined || !span) return
        const t = trimmed(r.source, span)
        const value = r.source.slice(t.start, t.end)
        if (!value || value !== text.trim() || !verbatim(d, r, t.start, t.end)) return
        const n = colorArg(call.name, i) ? parseColor(value) : HEX.test(value) ? parseColor(value) : undefined
        if (n === undefined) return
        out.push({
          range: rangeOf(d, r, t.start, t.end),
          color: { red: ((n >> 16) & 255) / 255, green: ((n >> 8) & 255) / 255, blue: (n & 255) / 255, alpha: 1 },
        })
      })
      return true
    })
  }
  return out
}

export function colorPresentations(d: Doc, color: ColorInformation["color"], range: Range) {
  const byte = (x: number) => Math.max(0, Math.min(255, Math.round(x * 255)))
  const n = (byte(color.red) << 16) | (byte(color.green) << 8) | byte(color.blue)
  const current = d.text.slice(offsetAt(d.text, range.start), offsetAt(d.text, range.end))
  let hex = `#${n.toString(16).padStart(6, "0")}`
  if (!/^#[0-9a-f]+$/.test(current)) hex = hex.toUpperCase()
  const asHex = { label: hex, textEdit: { range, newText: hex } }
  const asInt = { label: String(n), textEdit: { range, newText: String(n) } }
  if (/^\d+$/.test(current)) return [asInt, asHex]
  return current.startsWith("#") ? [asHex] : [asHex, asInt]
}

export interface DocumentSymbol {
  name: string
  detail?: string
  kind: number
  range: Range
  selectionRange: Range
  children?: DocumentSymbol[]
}

const contains = (outer: Range, inner: Range) =>
  (outer.start.line < inner.start.line ||
    (outer.start.line === inner.start.line && outer.start.character <= inner.start.character)) &&
  (outer.end.line > inner.end.line || (outer.end.line === inner.end.line && outer.end.character >= inner.end.character))

function functionSymbols(d: Doc, r: Region): DocumentSymbol[] {
  const ast = astOf(r.source)
  if (!ast) return []
  const out: DocumentSymbol[] = []
  walk(ast, (call) => {
    if (defOf(call.name)?.ignoreArgs) return false
    if (!builtin(call.name, LOCAL_DEF)) return true
    const l = layout(call)
    const n = nameArg(r.source, call, l)
    if (!n) return true
    const params = (call.args ?? []).slice(2).map((p) => staticText(p)?.trim() ?? "?")
    out.push({
      name: n.name,
      detail: `${call.name}${params.length ? ` [${params.join(";")}]` : ""}`,
      kind: 12,
      range: rangeOf(d, r, call.span.start, call.span.end),
      selectionRange: rangeOf(d, r, n.span.start, n.span.end),
    })
    return true
  })
  return out
}

export function documentSymbols(d: Doc): DocumentSymbol[] {
  if (!d.script) return regions(d).flatMap((r) => functionSymbols(d, r))
  return regions(d).map((r) => {
    const code = docRange(d, (r.map[0] as number) - 1, (r.map[r.map.length - 1] as number) + 1)
    const range = r.object ? docRange(d, r.object.start, r.object.end) : code
    const label = r.name ?? r.type
    const selection = label ? docRange(d, label.start, label.end) : code
    return {
      name: r.name?.value || r.type?.value || "code",
      detail: r.type ? `${r.type.value} command` : "DefeatScript",
      kind: r.type && !Object.hasOwn(SLASH_TYPES, r.type.value) ? 24 : 12,
      range,
      selectionRange: contains(range, selection) ? selection : code,
      children: functionSymbols(d, r),
    }
  })
}

interface Target {
  r: Region
  kind: "variable" | "function"
  name: string
  span: Span
}

const targetAt = (d: Doc, pos: Position): Target | undefined => {
  const at = locate(d, pos)
  const ast = at && astOf(at.r.source)
  if (!at || !ast) return undefined
  for (const call of callsAt(ast, at.off).reverse()) {
    const isVar = builtin(call.name, VARS)
    const isFn = builtin(call.name, LOCAL_DEF) || builtin(call.name, LOCAL_CALL)
    if (!isVar && !isFn) continue
    const l = layout(call)
    const indexes = builtin(call.name, LOCAL_DEF) ? (call.args ?? []).map((_, i) => i).filter((i) => i !== 1) : [0]
    for (const i of indexes) {
      const n = nameArg(at.r.source, call, l, i)
      if (n && at.off >= n.span.start && at.off <= n.span.end)
        return { r: at.r, kind: isVar || i >= 2 ? "variable" : "function", name: n.name, span: n.span }
    }
  }
  return undefined
}

function uses(t: Target): { spans: Span[]; unsafe: boolean } | undefined {
  const ast = astOf(t.r.source)
  if (!ast) return undefined
  const spans: Span[] = []
  let unsafe = false
  walk(ast, (call) => {
    if (defOf(call.name)?.ignoreArgs) return false
    const l = layout(call)
    const named = (i: number) => {
      const n = nameArg(t.r.source, call, l, i)
      if (n?.name === t.name) spans.push(n.span)
    }
    if (t.kind === "function") {
      if (builtin(call.name, LOCAL_DEF) || builtin(call.name, LOCAL_CALL)) named(0)
      return true
    }
    if (builtin(call.name, VARS)) named(0)
    else if (builtin(call.name, LOCAL_DEF)) for (let i = 2; i < (call.args?.length ?? 0); i++) named(i)
    const from = builtin(call.name, VARS) ? 1 : builtin(call.name, LOCAL_DEF) ? 1 : 0
    ;(call.args ?? []).forEach((parts, i) => {
      if (i < from || (builtin(call.name, LOCAL_DEF) && i >= 2)) return
      if (staticText(parts)?.trim() === t.name) unsafe = true
    })
    return true
  })
  return { spans, unsafe }
}

function occurrences(d: Doc, t: Target): Span[] | undefined {
  const found = uses(t)
  if (!found || found.unsafe || found.spans.some((s) => !verbatim(d, t.r, s.start, s.end))) return undefined
  return found.spans
}

const RENAMABLE = /^[^\s;[\]\\$"'`]+$/

export function prepareRename(d: Doc, pos: Position) {
  const t = targetAt(d, pos)
  if (!t || !occurrences(d, t)) return null
  return { range: rangeOf(d, t.r, t.span.start, t.span.end), placeholder: t.name }
}

export function rename(d: Doc, pos: Position, newName: string) {
  const t = targetAt(d, pos)
  const spans = t && occurrences(d, t)
  if (!t || !spans) return null
  validName(newName)
  return {
    changes: {
      [d.uri]: spans.map((s) => ({ range: rangeOf(d, t.r, s.start, s.end), newText: newName })),
    },
  }
}

export interface CodeAction {
  title: string
  kind: "quickfix"
  diagnostics: Diagnostic[]
  isPreferred?: boolean
  edit?: { changes: Record<string, { range: Range; newText: string }[]> }
  command?: { title: string; command: string; arguments?: unknown[] }
}

export const ALLOW_UNSAFE_COMMAND = "defeatscript.allowUnsafe"

function callOf(d: Doc, diag: Diagnostic): { r: Region; call: Call; l: Layout } | undefined {
  const at = regionAt(d, offsetAt(d.text, diag.range.start))
  const ast = at && astOf(at.r.source)
  if (!at || !ast) return undefined
  let found: Call | undefined
  walk(ast, (c) => {
    if (c.span.start === at.off) found ??= c
    return found === undefined && c.span.start <= at.off && at.off <= c.span.end
  })
  return found && { r: at.r, call: found, l: layout(found) }
}

const fix = (
  d: Doc,
  diag: Diagnostic,
  title: string,
  edits: { range: Range; newText: string }[],
  isPreferred = false,
): CodeAction => ({
  title,
  kind: "quickfix",
  diagnostics: [diag],
  ...(isPreferred ? { isPreferred } : {}),
  edit: { changes: { [d.uri]: edits } },
})

const parses = (source: string) => {
  try {
    parse(source)
    return true
  } catch {
    return false
  }
}

function unknownFunctionFixes(d: Doc, diag: Diagnostic): CodeAction[] {
  const at = callOf(d, diag)
  if (!at || registry.get(at.call.name)) return []
  const { r, call, l } = at
  if (!verbatim(d, r, l.name.start, l.name.end)) return []
  const names = [...registry.names()].map((n) => n.slice(1))
  return closest(call.name.slice(1), names).map((name, i) =>
    fix(
      d,
      diag,
      `Did you mean \`$${name}\`?`,
      [{ range: rangeOf(d, r, l.name.start, l.name.end), newText: name }],
      i === 0,
    ),
  )
}

function unclosedFixes(d: Doc, diag: Diagnostic): CodeAction[] {
  const at = regionAt(d, offsetAt(d.text, diag.range.start))
  if (!at) return []
  const { r } = at
  const src = r.source
  const out: CodeAction[] = []
  const eol = src.indexOf("\n", at.off)
  const end = src.trimEnd().length
  const places = [...new Set([eol < 0 ? end : src.slice(0, eol).trimEnd().length, end])]
  for (const place of places)
    for (let k = 1; k <= 16; k++) {
      const brackets = "]".repeat(k)
      if (!parses(src.slice(0, place) + brackets + src.slice(place))) continue
      const where = place === end ? "at the end of the code" : "at the end of the line"
      const pos = rangeOf(d, r, place, place).start
      const edit = { range: { start: pos, end: pos }, newText: brackets }
      out.push(fix(d, diag, `Insert missing \`${brackets}\` ${where}`, [edit], out.length === 0))
      break
    }
  return out
}

function enumFixes(d: Doc, diag: Diagnostic): CodeAction[] {
  const at = callOf(d, diag)
  const index =
    typeof diag.data?.index === "number"
      ? diag.data.index
      : Number(/for argument (\d+)/.exec(diag.message)?.[1] ?? 0) - 1
  const def = at && registry.get(at.call.name)
  const spec = def && argAt(def, index)
  const span = at?.l.args[index]
  if (!at || !spec || spec.kind !== "enum" || !span) return []
  const values = spec.values ?? []
  const given = at.r.source.slice(span.start, span.end).trim()
  const near = closest(given, values, values.length)
  const order = values.length <= 10 ? [...near, ...values.filter((v) => !near.includes(v))] : near.slice(0, 5)
  if (!verbatim(d, at.r, span.start, span.end)) return []
  const range = rangeOf(d, at.r, span.start, span.end)
  return order.map((v, i) =>
    fix(d, diag, `Replace with \`${v}\``, [{ range, newText: encode(d, at.r, v) }], i === 0 && near.includes(v)),
  )
}

function arityFixes(d: Doc, diag: Diagnostic): CodeAction[] {
  const max = /expects at most (\d+) argument/.exec(diag.message)?.[1]
  const at = max !== undefined ? callOf(d, diag) : undefined
  const open = at?.l.open
  const close = at?.l.close
  if (!at || open === undefined || close === undefined) return []
  const { l, r } = at
  const n = Number(max)
  const extra = l.args.length - n
  if (extra <= 0) return []
  const span =
    n === 0 ? { start: open, end: close + 1 } : { start: (l.args[n - 1] as Span).end, end: (l.args.at(-1) as Span).end }
  const title = extra === 1 ? "Remove the extra argument" : `Remove the ${extra} extra arguments`
  return [fix(d, diag, title, [{ range: rangeOf(d, r, span.start, span.end), newText: "" }], true)]
}

function eventFixes(d: Doc, diag: Diagnostic): CodeAction[] {
  const start = offsetAt(d.text, diag.range.start)
  const t = typeLiterals(d).find((x) => x.start === start)
  if (!t || d.text.slice(t.start, t.end) !== t.value) return []
  const names = [...eventNames(), ...Object.keys(SLASH_TYPES)]
  return closest(t.value, names).map((name, i) =>
    fix(d, diag, `Replace with \`${name}\``, [{ range: docRange(d, t.start, t.end), newText: name }], i === 0),
  )
}

function unusedFixes(d: Doc, diag: Diagnostic): CodeAction[] {
  const at = regionAt(d, offsetAt(d.text, diag.range.start))
  const ast = at && astOf(at.r.source)
  if (!at || !ast) return []
  const call = callsAt(ast, at.off).at(-1)
  if (!call || !builtin(call.name, VAR_SET) || !(call.args ?? []).every((p) => staticText(p) !== undefined)) return []
  if (call.negated || call.silent || call.props.length || !verbatim(d, at.r, call.span.start, call.span.end)) return []
  return [
    fix(d, diag, "Remove the unused variable", [
      { range: rangeOf(d, at.r, call.span.start, call.span.end), newText: "" },
    ]),
  ]
}

const FIXES: Record<string, (d: Doc, diag: Diagnostic) => CodeAction[]> = {
  "unknown-function": unknownFunctionFixes,
  "unclosed-bracket": unclosedFixes,
  "unknown-enum": enumFixes,
  arity: arityFixes,
  "unknown-event": eventFixes,
  "unused-variable": unusedFixes,
  unsafe: (_d, diag) => [
    {
      title: "Allow unsafe functions",
      kind: "quickfix",
      diagnostics: [diag],
      command: { title: "Allow unsafe functions", command: ALLOW_UNSAFE_COMMAND },
    },
  ],
}

export function codeActions(d: Doc, diagnostics: readonly Diagnostic[], only?: readonly string[]): CodeAction[] {
  if (only?.length && !only.some((k) => k === "quickfix" || k === "")) return []
  return diagnostics.flatMap((diag) => {
    const code = diag.source === "defeatscript" ? diag.code : undefined
    const make = typeof code === "string" && Object.hasOwn(FIXES, code) ? FIXES[code] : undefined
    if (!make) return []
    try {
      return make(d, diag)
    } catch {
      return []
    }
  })
}

export interface TextEdit {
  range: Range
  newText: string
}

export interface FormattingOptions {
  tabSize?: number
  insertSpaces?: boolean
}

const BLANK = /[ \t]/

function freeWhitespace(r: Region, ast: readonly Part[]): { free: Uint8Array; blocks: [number, number][] } {
  const free = new Uint8Array(r.source.length + 1)
  const blocks: [number, number][] = []
  const mark = (start: number, end: number) => free.fill(1, start, end)
  walk(ast, (call) => {
    const def = defOf(call.name)
    const l = layout(call)
    if (l.open !== undefined && l.close !== undefined) blocks.push([l.open, l.close])
    if (def?.ignoreArgs) {
      if (builtin(call.name, COMMENT) && l.open !== undefined && l.close !== undefined) mark(l.open + 1, l.close)
      return false
    }
    const specs = def?.args ?? []
    const last = specs.at(-1)
    ;(call.args ?? []).forEach((parts, i) => {
      const spec = i < specs.length ? specs[i] : last?.isRest ? last : undefined
      if (!spec || !CONDITION_KINDS.has(spec.kind)) return
      const { operands } = conditionParts(r.source, parts)
      if (!operands.length) return
      for (const p of parts) if (p.kind === "text") mark(p.span.start, p.span.end)
      for (const o of operands) if (o.quoted) free.fill(0, o.span.start, o.span.end)
    })
    return true
  })
  const src = r.source
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 92) free[++i] = 0
  return { free, blocks }
}

export function formatting(d: Doc, options: FormattingOptions = {}, range?: Range): TextEdit[] {
  const size = Math.max(1, Math.min(16, Math.floor(options.tabSize ?? 2) || 2))
  const unit = options.insertSpaces === false ? "\t" : " ".repeat(size)
  const edits: TextEdit[] = []
  for (const r of regions(d)) {
    const ast = astOf(r.source)
    if (!ast) continue
    const src = r.source
    const { free, blocks } = freeWhitespace(r, ast)
    const open = (r.map[0] as number) - 1
    const lineStart = d.script ? d.text.lastIndexOf("\n", open) + 1 : 0
    const base = d.script ? (/^[ \t]*/.exec(d.text.slice(lineStart, open + 1))?.[0] ?? "") : ""
    const ok = (start: number, end: number) =>
      free.subarray(start, end).every((x) => x === 1) && verbatim(d, r, start, end)
    const edit = (start: number, end: number, newText: string) => {
      if (src.slice(start, end) === newText) return
      const at = rangeOf(d, r, start, end)
      if (range && (at.start.line < range.start.line || at.start.line > range.end.line)) return
      edits.push({ range: at, newText })
    }
    for (let k = 0; k < src.length; k++) {
      if (src[k] !== "\n" || !/[\n\r]/.test(d.text[r.map[k] as number] ?? "") || !free[k]) continue
      let end = k
      if (src[end - 1] === "\r") end--
      let start = end
      while (start > 0 && BLANK.test(src[start - 1] as string)) start--
      if (start < end && src[start - 1] !== "\n" && ok(start, end)) edit(start, end, "")
      let m = k + 1
      while (m < src.length && BLANK.test(src[m] as string)) m++
      if (m >= src.length || !ok(k + 1, m)) continue
      if (src[m] === "\n" || src[m] === "\r") {
        edit(k + 1, m, "")
        continue
      }
      const depth = blocks.filter(([a, b]) => a < m && m < b).length
      edit(k + 1, m, base + unit.repeat(depth))
    }
  }
  return edits
}

export interface Location {
  uri: string
  range: Range
}

export type NameTarget =
  { kind: "stored"; scope: string; name: string } | { kind: "command"; type?: string; name: string }

export interface NameUse extends Location {
  renamable: boolean
}

const STORED = /^\$(?:set|get|delete)(Global|User|Guild)Var$/
const COMMAND_INFO = new Set(["$commandInfo"])
const COMMAND_TYPE = "messageCreate"

const storedScope = (name: string) => (meta.get(name)?.builtin ? STORED.exec(name)?.[1] : undefined)

function nameArgOf(src: string, call: Call, l: Layout): { target: NameTarget; span: Span } | undefined {
  const scope = storedScope(call.name)
  const command = builtin(call.name, COMMAND_INFO)
  if (!scope && !command) return undefined
  const n = nameArg(src, call, l, command ? 1 : 0)
  if (!n) return undefined
  const target: NameTarget = scope
    ? { kind: "stored", scope, name: n.name }
    : { kind: "command", type: nameArg(src, call, l, 0)?.name, name: n.name }
  return { target, span: n.span }
}

const commandLiterals = (d: Doc): (Literal & { type: string })[] => {
  const seen = new Map<number, Literal & { type: string }>()
  for (const r of regions(d))
    if (r.name?.value) seen.set(r.name.start, { ...r.name, type: r.type?.value ?? COMMAND_TYPE })
  return [...seen.values()]
}

export function nameTargetAt(d: Doc, pos: Position): { target: NameTarget; range: Range } | undefined {
  const target = offsetAt(d.text, pos)
  if (d.script)
    for (const lit of commandLiterals(d))
      if (target >= lit.start && target <= lit.end)
        return { target: { kind: "command", type: lit.type, name: lit.value }, range: docRange(d, lit.start, lit.end) }
  const at = locate(d, pos)
  const ast = at && astOf(at.r.source)
  if (!at || !ast) return undefined
  for (const call of callsAt(ast, at.off).reverse()) {
    const found = nameArgOf(at.r.source, call, layout(call))
    if (found && at.off >= found.span.start && at.off <= found.span.end)
      return { target: found.target, range: rangeOf(d, at.r, found.span.start, found.span.end) }
  }
  return undefined
}

const sameType = (a?: string, b?: string) => a === undefined || b === undefined || a === b

const known = (t: NameTarget) => t.kind === "stored" || t.type !== undefined

const sameTarget = (a: NameTarget, b: NameTarget) =>
  a.kind === b.kind &&
  a.name === b.name &&
  (a.kind === "stored" ? a.scope === (b as typeof a).scope : sameType(a.type, (b as typeof a).type))

export function nameUses(d: Doc, t: NameTarget, commandFile?: string): NameUse[] {
  const out: NameUse[] = []
  if (t.kind === "command" && commandFile === t.name && !d.script && sameType(t.type, COMMAND_TYPE))
    out.push({ uri: d.uri, range: docRange(d, 0, 0), renamable: false })
  if (t.kind === "command" && d.script)
    for (const lit of commandLiterals(d))
      if (lit.value === t.name && sameType(t.type, lit.type))
        out.push({
          uri: d.uri,
          range: docRange(d, lit.start, lit.end),
          renamable: known(t) && d.text.slice(lit.start, lit.end) === lit.value,
        })
  for (const r of regions(d)) {
    const ast = astOf(r.source)
    if (!ast) continue
    walk(ast, (call) => {
      if (defOf(call.name)?.ignoreArgs) return false
      const found = call.args ? nameArgOf(r.source, call, layout(call)) : undefined
      if (found && sameTarget(found.target, t))
        out.push({
          uri: d.uri,
          range: rangeOf(d, r, found.span.start, found.span.end),
          renamable: known(t) && known(found.target) && verbatim(d, r, found.span.start, found.span.end),
        })
      return true
    })
  }
  return out
}

export function localUses(d: Doc, pos: Position): Location[] | undefined {
  const t = targetAt(d, pos)
  const found = t && uses(t)
  if (!t || !found) return undefined
  return found.spans.map((s) => ({ uri: d.uri, range: rangeOf(d, t.r, s.start, s.end) }))
}

export function documentHighlights(d: Doc, pos: Position, commandFile?: string): { range: Range }[] {
  const local = localUses(d, pos)
  if (local) return local.map(({ range }) => ({ range }))
  const t = nameTargetAt(d, pos)
  return t ? nameUses(d, t.target, commandFile).map(({ range }) => ({ range })) : []
}

export const validName = (name: string) => {
  if (!RENAMABLE.test(name)) throw new Error(`"${name}" cannot be a name: no spaces, ; [ ] \\ $ or quotes`)
}

export interface SymbolInformation {
  name: string
  kind: number
  location: Location
  containerName?: string
}

export function commandSymbols(d: Doc, commandFile?: string): SymbolInformation[] {
  if (!d.script)
    return commandFile
      ? [{ name: commandFile, kind: 12, location: { uri: d.uri, range: docRange(d, 0, 0) }, containerName: "command" }]
      : []
  const seen = new Set<string>()
  return documentSymbols(d).flatMap((s) => {
    const key = `${s.name}\0${s.selectionRange.start.line}:${s.selectionRange.start.character}`
    if (s.name === "code" || seen.has(key)) return []
    seen.add(key)
    return [{ name: s.name, kind: s.kind, location: { uri: d.uri, range: s.selectionRange }, containerName: s.detail }]
  })
}

export const matchesQuery = (name: string, query: string) => {
  const lower = name.toLowerCase()
  let at = 0
  for (const c of query.toLowerCase()) {
    at = lower.indexOf(c, at) + 1
    if (!at) return false
  }
  return true
}
