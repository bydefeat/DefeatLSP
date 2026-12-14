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

// ---------------------------------------------------------------------------------------------------------
// what the stdlib's functions mean, for the features that read names out of their arguments

/** A built-in function, not one an extension replaced: only then are its arguments known to mean this. */
const builtin = (name: string, set: ReadonlySet<string>) => set.has(name) && meta.get(name)?.builtin === true

/** Functions whose first argument is a variable name: set, updated (read and set) or read. */
const VAR_SET = new Set(["$let"])
const VAR_UPDATE = new Set(["$letSum", "$letSub", "$letMulti", "$letDivide"])
const VAR_READ = new Set(["$get", "$has", "$delete", "$env"])
/** Reads that fail (give nothing) when the variable was never set: $has and $delete are how scripts check */
const VAR_NEEDS = new Set(["$get", "$env"])
const VARS = new Set([...VAR_SET, ...VAR_UPDATE, ...VAR_READ])
/** Variables functions set without being given the name ($httpRequest's result, $cooldown's time left). */
const IMPLICIT = new Set(["result", "cooldown"])
/** `$fn[name;code;params...]` defines a local function; `$call[name;args...]` calls one. */
const LOCAL_DEF = new Set(["$fn", "$localFunction"])
const LOCAL_CALL = new Set(["$call", "$callLocalFunction"])
const COMMENT = new Set(["$c"])
const CONDITION_KINDS = new Set(["expr", "lazyExpr"])

/** The span of the text of a source slice without the whitespace around it. */
const trimmed = (src: string, s: Span): Span => {
  let { start, end } = s
  while (start < end && /\s/.test(src[start] as string)) start++
  while (end > start && /\s/.test(src[end - 1] as string)) end--
  return { start, end }
}

/** The name in a call's first argument when it is plain text: its span and value. */
function nameArg(src: string, call: Call, l: Layout, index = 0): { name: string; span: Span } | undefined {
  const parts = call.args?.[index]
  const span = l.args[index]
  if (!parts || !span) return undefined
  const text = staticText(parts)
  if (text === undefined) return undefined
  const t = trimmed(src, span)
  const name = src.slice(t.start, t.end)
  // escapes make the value differ from the source: such a name is not worked with
  return name && name === text.trim() && !/[\s$]/.test(name) ? { name, span: t } : undefined
}

const defOf = (name: string): FunctionDef | undefined => registry.get(name)

// ---------------------------------------------------------------------------------------------------------
// variables

interface VarUse {
  r: Region
  call: Call
  name: string
  span: Span
  role: "set" | "update" | "read"
}

interface VarInfo {
  uses: VarUse[]
  /** plain text arguments of other functions: a name there may be a variable ($loop's, $try's, $fn's...) */
  mentions: Set<string>
  /** a variable function was given a name built at run time: any variable may be read or set */
  dynamicRead: boolean
  dynamicSet: boolean
  /** a region does not parse: what it reads and sets is unknown */
  incomplete: boolean
}

function variables(d: Doc): VarInfo {
  const info: VarInfo = { uses: [], mentions: new Set(), dynamicRead: false, dynamicSet: false, incomplete: false }
  for (const r of regions(d)) {
    const ast = astOf(r.source)
    if (!ast) {
      info.incomplete = true
      continue
    }
    walk(ast, (call) => {
      const def = defOf(call.name)
      if (def?.ignoreArgs) return false
      const args = call.args ?? []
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
  }
  return info
}

/**
 * `$let` variables nothing reads (a hint, shown faded) and `$get`/`$env` of variables nothing sets (a
 * warning). Conservative: a name built at run time (`$get[$get[k]]`), a name also written as the plain text
 * of another function's argument (a `$loop` or `$try` variable, a `$fn` parameter), or code that does not
 * parse turns the check off rather than risk a false report. Names are compared across the whole document.
 */
export function variableDiagnostics(d: Doc): Diagnostic[] {
  const info = variables(d)
  if (info.incomplete) return []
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
      !IMPLICIT.has(u.name)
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

// ---------------------------------------------------------------------------------------------------------
// events: the `type:` next to a `code:` in TS/JS

/** Types of a command that are not events: where a slash command is registered. */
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

/** The names of the intents in a bit set. */
export const intentNames = (bits: number): string[] => INTENTS.filter(([, b]) => bits & b).map(([n]) => n)

const eventInfo = (name: string): { dispatch: string | null; intents: number } | undefined =>
  Object.hasOwn(events, name)
    ? (events as Record<string, { dispatch: string | null; intents: number }>)[name]
    : undefined

/** What a command type means, in markdown, or undefined for a type DefeatScript does not know. */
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

/** The distinct `type:` literals of the objects holding code. */
const typeLiterals = (d: Doc): Literal[] => {
  if (!d.script) return []
  const seen = new Map<number, Literal>()
  for (const r of regions(d)) if (r.type) seen.set(r.type.start, r.type)
  return [...seen.values()]
}

/** A warning on each `type:` that is no event DefeatScript knows (an extension can add its own). */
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

// ---------------------------------------------------------------------------------------------------------
// hover for the $!/$# flags and the operators of conditions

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

/** The operators of a condition and its literal operands, from the tree parseExpr builds. */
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
      // between the two sides there is only the operator, parentheses and space
      const at = src.indexOf(e.op, e.left.span.end)
      if (at >= 0 && at < e.right.span.start) ops.push({ op: e.op, start: at, end: at + e.op.length })
      visit(e.left)
      visit(e.right)
    }
  }
  visit(expr)
  return { ops, operands }
}

/** The argument of call holding off, and its spec. */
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

// ---------------------------------------------------------------------------------------------------------
// folding

export interface FoldingRange {
  startLine: number
  endLine: number
  kind?: "comment" | "region"
}

/** Calls whose brackets span lines fold, `$c[...]` comments as comments. */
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
      // a ] that starts its line stays visible, as for braces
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

// ---------------------------------------------------------------------------------------------------------
// semantic tokens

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
  /** document offsets */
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
      // $fn[name;code;params...] and $call[name;...]: the names of a local function and its parameters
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

/**
 * Semantic tokens, encoded as LSP wants them (relative lines and characters, five numbers each), for the
 * whole document or the lines of range.
 */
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
    // tokens never overlap: the first of two that do is kept
    if (t.start < last) continue
    last = t.end
    const a = docRange(d, t.start, t.end)
    // a token on several lines (a comment) is one per line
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

// ---------------------------------------------------------------------------------------------------------
// colours

/** Discord's named colours, as DefeatScript's parseColor reads them (it is not exported). */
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

/** A colour as DefeatScript reads one: a Discord colour name, #rrggbb or #rgb (# optional) or a number. */
export function parseColor(text: string): number | undefined {
  const t = text.trim()
  const named = Object.entries(NAMED_COLORS).find(([k]) => k.toLowerCase() === t.toLowerCase())
  if (named) return named[1]
  if (/^#?[0-9a-f]{6}$/i.test(t)) return Number.parseInt(t.replace("#", ""), 16)
  if (/^#?[0-9a-f]{3}$/i.test(t)) return Number.parseInt([...t.replace("#", "")].map((c) => c + c).join(""), 16)
  if (/^\d+$/.test(t) && Number(t) <= 0xffffff) return Number(t)
  return undefined
}

/** The built-in functions taking a colour, and which arguments are colours. */
const COLOR_ARGS: Record<string, number[]> = {
  $color: [0],
  $addContainer: [1],
  $addRole: [2],
  $editRole: [3],
  $editRoleColors: [2, 3, 4],
}

/** Whether argument i of a call is a colour: of a built-in that takes one there, as a string. */
const colorArg = (name: string, i: number) =>
  Object.hasOwn(COLOR_ARGS, name) &&
  COLOR_ARGS[name]?.includes(i) &&
  meta.get(name)?.builtin === true &&
  argAt(meta.get(name)?.fn as FunctionDef, i)?.kind === "string"

export interface ColorInformation {
  range: Range
  color: { red: number; green: number; blue: number; alpha: number }
}

/**
 * Colours written in the code: the colour arguments of `$color`, `$addContainer`, the role functions (a
 * name, a hex or a number), and any argument that is exactly a `#rrggbb` or `#rgb` hex.
 */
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

/** How a colour picked in the editor is written: as the hex or the number the code used, or the other. */
export function colorPresentations(d: Doc, color: ColorInformation["color"], range: Range) {
  const byte = (x: number) => Math.max(0, Math.min(255, Math.round(x * 255)))
  const n = (byte(color.red) << 16) | (byte(color.green) << 8) | byte(color.blue)
  const current = d.text.slice(offsetAt(d.text, range.start), offsetAt(d.text, range.end))
  let hex = `#${n.toString(16).padStart(6, "0")}`
  // the case of the hex written there is kept
  if (!/^#[0-9a-f]+$/.test(current)) hex = hex.toUpperCase()
  const asHex = { label: hex, textEdit: { range, newText: hex } }
  const asInt = { label: String(n), textEdit: { range, newText: String(n) } }
  if (/^\d+$/.test(current)) return [asInt, asHex]
  return current.startsWith("#") ? [asHex] : [asHex, asInt]
}

// ---------------------------------------------------------------------------------------------------------
// document symbols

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

/** The `$fn`/`$localFunction` definitions of a region. */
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

/**
 * Outline: in .ds files the local functions; in TS/JS each `code:` (named by its object's `name:`, else its
 * `type:`) with the local functions it defines.
 */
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

// ---------------------------------------------------------------------------------------------------------
// rename: variables and local functions, within one region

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

/** Every place of a name in the target's region, or undefined when one cannot be renamed safely. */
function occurrences(d: Doc, t: Target): Span[] | undefined {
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
    // the name as plain text of another function's argument may be a variable ($loop's, $try's) or not
    const from = builtin(call.name, VARS) ? 1 : builtin(call.name, LOCAL_DEF) ? 1 : 0
    ;(call.args ?? []).forEach((parts, i) => {
      if (i < from || (builtin(call.name, LOCAL_DEF) && i >= 2)) return
      if (staticText(parts)?.trim() === t.name) unsafe = true
    })
    return true
  })
  if (unsafe || spans.some((s) => !verbatim(d, t.r, s.start, s.end))) return undefined
  return spans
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
  if (!RENAMABLE.test(newName)) throw new Error(`"${newName}" cannot be a name: no spaces, ; [ ] \\ $ or quotes`)
  return {
    changes: {
      [d.uri]: spans.map((s) => ({ range: rangeOf(d, t.r, s.start, s.end), newText: newName })),
    },
  }
}

// ---------------------------------------------------------------------------------------------------------
// quick fixes

export interface CodeAction {
  title: string
  kind: "quickfix"
  diagnostics: Diagnostic[]
  isPreferred?: boolean
  edit?: { changes: Record<string, { range: Range; newText: string }[]> }
  command?: { title: string; command: string; arguments?: unknown[] }
}

/** The command the client runs to set `defeatscript.allowUnsafe` to true. */
export const ALLOW_UNSAFE_COMMAND = "defeatscript.allowUnsafe"

/** The call a diagnostic is on: the one starting where its range starts. */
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
  // ] added at the end of the line the [ opens on, or at the end of the code: as many as make it parse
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
  // data.index counts from 0, the message from 1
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
  // with no argument allowed the brackets go too; else from the ; after the last allowed one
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
  // only a $let whose value runs nothing: removing it changes nothing else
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

/** Quick fixes for the DefeatScript diagnostics the editor sends with a codeAction request. */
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
