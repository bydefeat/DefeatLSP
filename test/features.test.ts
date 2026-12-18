import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { DefeatError } from "@bydefeat/defeatscript"
import {
  classify,
  codeActions,
  colorPresentations,
  commandSymbols,
  completion,
  type Diagnostic,
  definition,
  diagnostics,
  doc,
  documentColors,
  documentHighlights,
  documentSymbols,
  foldingRanges,
  formatting,
  functionList,
  hover,
  loadExtensions,
  matchesQuery,
  meta,
  nameTargetAt,
  nameUses,
  positionAt,
  prepareRename,
  rename,
  resetFunctions,
  semanticTokens,
  signatureHelp,
  tokenModifiers,
  tokenTypes,
  useFunctions,
} from "../src/server"
import { cachedFiles, defeatFile, readSource, scanned, workspaceFiles } from "../src/workspace"

const ds = (text: string) => doc("file:///f.ds", text)
const pos = (text: string, needle: string, delta = 0) => positionAt(text, text.indexOf(needle) + delta)
const codes = (list: Diagnostic[]) => list.map((x) => x.code)

const apply = (text: string, action: { edit?: { changes: Record<string, { range: any; newText: string }[]> } }) => {
  const edits = Object.values(action.edit?.changes ?? {}).flat()
  const off = (p: { line: number; character: number }) => {
    const lines = text.split("\n")
    return lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character
  }
  let out = text
  for (const e of [...edits].sort((a, b) => off(b.range.start) - off(a.range.start)))
    out = out.slice(0, off(e.range.start)) + e.newText + out.slice(off(e.range.end))
  return out
}

const dirs: string[] = []
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

test("every diagnostic has a stable code", () => {
  expect(codes(diagnostics(ds("$sendd[x]")))).toEqual(["unknown-function"])
  expect(codes(diagnostics(ds("$if[$round[1]")))).toEqual(["unclosed-bracket"])
  expect(codes(diagnostics(ds("$round[abc]")))).toEqual(["arg-type"])
  expect(codes(diagnostics(ds("$round[1;2;3]")))).toEqual(["arity"])
  expect(codes(diagnostics(ds("$round")))).toEqual(["arity"])
  expect(codes(diagnostics(ds("$function[x;y]")))).toContain("unsafe")
  expect(codes(diagnostics(ds("$logger[Debugg;x]")))).toEqual(["unknown-enum"])
  expect(codes(diagnostics(ds("$if[1 == ;a;b]")))).toEqual(["syntax"])
  const e = diagnostics(ds("$logger[Debugg;x]"))[0]
  expect(e?.data).toEqual({ name: "$logger", index: 0, values: expect.arrayContaining(["Debug", "Info"]) })
  expect(diagnostics(ds("$round[1;2;3]"))[0]?.data).toEqual({ name: "$round", max: 2 })
})

test("an error's own code wins over its wording", () => {
  const coded = (message: string, code?: unknown) => Object.assign(new DefeatError(message), { code })
  expect(classify(coded("a reworded message", "unclosed-bracket"))).toEqual({ code: "unclosed-bracket" })
  expect(classify(coded("Unknown function $x", "unknown-function"))).toEqual({
    code: "unknown-function",
    data: { name: "$x" },
  })
  expect(classify(coded("Unknown function $x", 7))).toEqual({ code: "unknown-function", data: { name: "$x" } })
  expect(classify(coded("a reworded message"))).toEqual({ code: "syntax" })
})

test("completion writes quotes, backslashes and snippet characters so the string still holds the value", () => {
  useFunctions({
    name: "quoting",
    functions: [
      {
        name: "$lspQuote",
        run: () => 1,
        args: [{ kind: "enum", values: ['a"b', "c\\d", "e,f|g}h"] }],
      } as never,
    ],
  })
  const text = 'x = { code: "$lspQ" }'
  const d = doc("file:///q.ts", text)
  const item = completion(d, pos(text, "lspQ", 4)).find((i: any) => i.label === "$lspQuote") as any
  expect(item.textEdit.newText).toBe('\\$lspQuote[${1|a\\\\"b,c\\\\\\\\d,e\\,f\\|g}h|}]')
  const inArg = 'x = { code: "$lspQuote[" }'
  const values = completion(doc("file:///q.ts", inArg), pos(inArg, "[", 1)).map((i: any) => i.textEdit.newText)
  expect(values).toEqual(['a\\"b', "c\\\\d", "e,f|g}h"])
  expect(completion(ds("$lspQuote["), { line: 0, character: 10 }).map((i: any) => i.textEdit.newText)).toEqual([
    'a"b',
    "c\\d",
    "e,f|g}h",
  ])
})

test("variables a host or an extension provides are not reported as never set", () => {
  useFunctions({ name: "hosting", functions: [{ name: "$lspHost", run: () => 1, args: [{ kind: "lazy" }] } as never] })
  const quiet = (text: string) => codes(diagnostics(ds(text))).filter((c) => c.endsWith("variable"))
  expect(quiet("$env[user;name]")).toEqual([])
  expect(quiet("$lspHost[$get[row]]")).toEqual([])
  expect(quiet("$lspHost[x]$get[row]")).toEqual(["undefined-variable"])
  expect(quiet("$if[true;$get[row]]")).toEqual(["undefined-variable"])
})

test("a call's flags come in parser order: $!# names a call, $#! does not", () => {
  const help = (text: string) => signatureHelp(ds(text), { line: 0, character: text.length })
  expect(help("$!#round[")?.signatures[0]?.label).toBe("$round[number;number?]")
  expect(help("$#!round[")).toBeNull()
})

test("a re-export check reads only module files up to 1 MB, and spaces after import stay linear", () => {
  const dir = tempDir("lsp-big-")
  writeFileSync(join(dir, "big.ts"), `export * from "@bydefeat/defeatscript"\n${"//\n".repeat(400_000)}`)
  writeFileSync(join(dir, "data.json"), 'export * from "@bydefeat/defeatscript"\n')
  const file = join(dir, "a.ts")
  expect(defeatFile(file, 'import "./big"', [dir], [])).toBe(false)
  expect(defeatFile(file, 'import "./data.json"', [dir], [])).toBe(false)
  const start = performance.now()
  expect(defeatFile(undefined, `import${" ".repeat(200_000)}x`, [], [])).toBe(false)
  expect(performance.now() - start).toBeLessThan(500)
})

test("only JS/TS files that use DefeatScript count: an import, a local re-export or a commands folder", () => {
  const dir = tempDir("lsp-uses-")
  mkdirSync(join(dir, "lib"))
  writeFileSync(join(dir, "lib", "index.ts"), 'export { DefeatClient } from "@bydefeat/defeatscript"\n')
  writeFileSync(join(dir, "plain.ts"), "export const x = 1\n")
  const file = join(dir, "src", "a.ts")
  const uses = (text: string, path: string | undefined = file, folders = [dir]) =>
    defeatFile(path, text, folders, ["commands"])
  expect(uses('import { DefeatClient } from "@bydefeat/defeatscript"')).toBe(true)
  expect(uses('import type { Command } from "@bydefeat/defeatscript/core"')).toBe(true)
  expect(uses('const { run } = require("@bydefeat/defeatscript")')).toBe(true)
  expect(uses('const ds = await import("@bydefeat/defeatscript")', undefined)).toBe(true)
  expect(uses('import { x } from "@bydefeat/defeatscript-like"')).toBe(false)
  expect(uses('import { DefeatClient } from "../lib"')).toBe(true)
  expect(uses('import { DefeatClient } from "../lib/index.js"')).toBe(true)
  expect(uses('import { x } from "../plain.js"')).toBe(false)
  expect(uses('export default { type: "validation", code: "E1" }')).toBe(false)
  expect(uses("export default {}", join(dir, "commands", "ping.ts"))).toBe(true)
  expect(uses("export default {}", join(dir, "commands", "sub", "ping.ts"))).toBe(true)
  expect(uses("export default {}", join(`${dir}x`, "commands", "ping.ts"))).toBe(false)
  expect(uses("export default {}", join(dir, "commandsx", "ping.ts"))).toBe(false)
})

test("unknown function: did you mean, up to three, best first", () => {
  const text = "hi $sendd[x]"
  const d = ds(text)
  const actions = codeActions(d, diagnostics(d))
  expect(actions[0]?.title).toBe("Did you mean `$send`?")
  expect(actions[0]?.isPreferred).toBe(true)
  expect(actions.length).toBeLessThanOrEqual(3)
  expect(apply(text, actions[0] as any)).toBe("hi $send[x]")
  const flagged = ds("$!#ROUND[1]")
  const fix = codeActions(flagged, diagnostics(flagged))[0]
  expect(apply("$!#ROUND[1]", fix as any)).toBe("$!#round[1]")
  const far = ds("$qqqqqqqqqqqq")
  expect(codeActions(far, diagnostics(far))).toEqual([])
})

test("unknown function fixes work inside code: strings of TS", () => {
  const text = 'export const c = { code: "a\\n$sendd[x]" }'
  const d = doc("file:///c.ts", text)
  const fix = codeActions(d, diagnostics(d))[0]
  expect(apply(text, fix as any)).toBe('export const c = { code: "a\\n$send[x]" }')
})

test("unclosed bracket: insert the missing ] where it makes the code parse", () => {
  const one = "$if[a;$round[1]"
  const d = ds(one)
  const actions = codeActions(d, diagnostics(d))
  expect(actions.map((a) => a.title)).toEqual(["Insert missing `]` at the end of the code"])
  expect(apply(one, actions[0] as any)).toBe("$if[a;$round[1]]")
  expect(diagnostics(ds(apply(one, actions[0] as any)))).toEqual([])
  const two = "$if[$round[1;2\nok"
  const d2 = ds(two)
  const fixes = codeActions(d2, diagnostics(d2))
  expect(fixes.map((a) => a.title)).toEqual([
    "Insert missing `]]` at the end of the line",
    "Insert missing `]]` at the end of the code",
  ])
  expect(apply(two, fixes[0] as any)).toBe("$if[$round[1;2]]\nok")
})

test("invalid enum value: replace with the allowed values, closest first", () => {
  const text = "$logger[Debugg;x]"
  const d = ds(text)
  const actions = codeActions(d, diagnostics(d))
  expect(actions[0]?.title).toBe("Replace with `Debug`")
  expect(actions[0]?.isPreferred).toBe(true)
  expect(actions.map((a) => a.title)).toContain("Replace with `Info`")
  expect(apply(text, actions[0] as any)).toBe("$logger[Debug;x]")
})

test("extra arguments: remove them, brackets too when none is allowed", () => {
  const text = "$round[1;2;3;4]"
  const d = ds(text)
  const [fix] = codeActions(d, diagnostics(d))
  expect(fix?.title).toBe("Remove the 2 extra arguments")
  expect(apply(text, fix as any)).toBe("$round[1;2]")
  const none = ds("$ping[x]")
  const [drop] = codeActions(none, diagnostics(none))
  expect(apply("$ping[x]", drop as any)).toBe("$ping")
})

test("unsafe: a command the client runs to allow unsafe functions", () => {
  const d = ds("$function[x;y]")
  const unsafe = diagnostics(d).filter((x) => x.code === "unsafe")
  const [action] = codeActions(d, unsafe)
  expect(action).toMatchObject({
    title: "Allow unsafe functions",
    kind: "quickfix",
    command: { command: "defeatscript.allowUnsafe" },
  })
  expect(action?.command?.arguments).toBeUndefined()
})

test("code actions ignore other sources, unknown codes and other kinds", () => {
  const d = ds("$sendd")
  const [diag] = diagnostics(d)
  expect(codeActions(d, [{ ...(diag as Diagnostic), source: "other" as any }])).toEqual([])
  expect(codeActions(d, [{ ...(diag as Diagnostic), code: "constructor" }])).toEqual([])
  expect(codeActions(d, diagnostics(d), ["refactor"])).toEqual([])
  expect(codeActions(d, diagnostics(d), ["quickfix"]).length).toBeGreaterThan(0)
  expect(codeActions(ds("$send[x]"), [diag as Diagnostic])).toEqual([])
})

test("unused $let is a faded hint, $get of a name never set a warning", () => {
  const text = "$let[a;1]$let[b;2]$get[a]$get[c]$has[d]"
  const list = diagnostics(ds(text)).filter((x) => x.code.endsWith("variable"))
  expect(list.map((x) => [x.code, x.severity, x.tags])).toEqual([
    ["unused-variable", 4, [1]],
    ["undefined-variable", 2, undefined],
  ])
  expect(list[0]?.range).toEqual({ start: pos(text, "b;"), end: pos(text, "b;", 1) })
  expect(list[1]?.message).toBe('Variable "c" is never set in this script')
  const d = ds(text)
  const [remove] = codeActions(d, [list[0] as Diagnostic])
  expect(apply(text, remove as any)).toBe("$let[a;1]$get[a]$get[c]$has[d]")
  const runs = ds("$let[b;$sendMessage[x]]")
  expect(
    codeActions(
      runs,
      diagnostics(runs).filter((x) => x.code === "unused-variable"),
    ),
  ).toEqual([])
})

test("variable checks stay quiet when they cannot be sure", () => {
  const quiet = (text: string) => codes(diagnostics(ds(text))).filter((c) => c.endsWith("variable"))
  expect(quiet("$loop[3;$get[i];i]$try[$jsonParse[x];$get[err];err]$fn[f;$get[n];n]$get[result]")).toEqual([])
  expect(quiet("$let[a;1]$get[$get[k]]")).toEqual(["undefined-variable"])
  expect(quiet("$let[$get[k];1]$get[z]$let[k;1]")).toEqual([])
  expect(quiet("$get[a\\$b]$let[x;1")).toEqual([])
  expect(quiet("$c[$get[nothing]]")).toEqual([])
  expect(quiet("$letSum[n;1]$get[n]")).toEqual([])
  const ts = doc("file:///v.ts", 'const a = [{ code: "$let[shared;1]" }, { code: "$get[shared]" }]')
  expect(codes(diagnostics(ts))).toEqual(["unused-variable", "undefined-variable"])
  expect(diagnostics(ds("$let[a;1]"), false, { variables: false })).toEqual([])
})

test("calls spanning lines fold, comments as comments, in .ds and code: strings", () => {
  const text = "$if[$get[x] == 1;\n  yes;\n  no\n]\n$c[a\nnote]\n$round[1]"
  expect(foldingRanges(ds(text))).toEqual([
    { startLine: 0, endLine: 2 },
    { startLine: 4, endLine: 5, kind: "comment" },
  ])
  const BT = "`"
  const ts = doc("file:///f.ts", `x = {\n  code: ${BT}$if[a == b;\n    $round[1];\n    no]${BT},\n}`)
  expect(foldingRanges(ts)).toEqual([{ startLine: 1, endLine: 3 }])
  expect(foldingRanges(ds("$if[a;b"))).toEqual([])
})

const decode = (text: string, data: number[]) => {
  const lines = text.split("\n")
  const out: [number, number, string, string, string[]][] = []
  let line = 0
  let char = 0
  for (let i = 0; i < data.length; i += 5) {
    const [dl, dc, len, type, mods] = data.slice(i, i + 5) as number[]
    line += dl as number
    char = dl ? (dc as number) : char + (dc as number)
    out.push([
      line,
      char,
      (lines[line] ?? "").slice(char, char + (len as number)),
      tokenTypes[type as number] as string,
      tokenModifiers.filter((_, b) => (mods as number) & (1 << b)),
    ])
  }
  return out
}

test("semantic tokens: functions, variables, operators, literals, comments, flags", () => {
  expect(tokenTypes).toEqual([
    "function",
    "variable",
    "number",
    "operator",
    "comment",
    "string",
    "keyword",
    "parameter",
    "event",
  ])
  expect(tokenModifiers).toEqual(["unknown", "unsafe", "deprecated", "declaration", "defaultLibrary"])
  const text = '$let[x;5]$if[$get[x] >= 2 && "a b" != c;$!#sendd[1];true]$c[note\nmore]$function[a;b]'
  const tokens = decode(text, semanticTokens(ds(text)).data)
  expect(tokens).toEqual([
    [0, 0, "$let", "function", ["defaultLibrary"]],
    [0, 5, "x", "variable", ["declaration"]],
    [0, 7, "5", "number", []],
    [0, 9, "$if", "function", ["defaultLibrary"]],
    [0, 13, "$get", "function", ["defaultLibrary"]],
    [0, 18, "x", "variable", []],
    [0, 21, ">=", "operator", []],
    [0, 24, "2", "number", []],
    [0, 26, "&&", "operator", []],
    [0, 29, '"a b"', "string", []],
    [0, 35, "!=", "operator", []],
    [0, 40, "$!#", "keyword", []],
    [0, 43, "sendd", "function", ["unknown"]],
    [0, 52, "true", "keyword", []],
    [0, 57, "$c[note", "comment", []],
    [1, 0, "more]", "comment", []],
    [1, 5, "$function", "function", ["unsafe", "defaultLibrary"]],
  ])
  const ranged = decode(
    text,
    semanticTokens(ds(text), { start: { line: 1, character: 0 }, end: { line: 1, character: 9 } }).data,
  )
  expect(ranged.map((t) => t[2])).toEqual(["more]", "$function"])
})

test("semantic tokens map into code: strings and mark local functions and events", () => {
  const text = 'const c = { type: "messageCreate", code: "$fn[greet;$get[n];n]$call[greet;1]" }'
  const tokens = decode(text, semanticTokens(doc("file:///t.ts", text)).data)
  expect(tokens.map(([, c, t, type, mods]) => [c, t, type, mods.join(",")])).toEqual([
    [19, "messageCreate", "event", ""],
    [42, "$fn", "function", "defaultLibrary"],
    [46, "greet", "function", "declaration"],
    [52, "$get", "function", "defaultLibrary"],
    [57, "n", "variable", ""],
    [60, "n", "parameter", "declaration"],
    [62, "$call", "function", "defaultLibrary"],
    [68, "greet", "function", ""],
    [74, "1", "number", ""],
  ])
})

test("colours: colour arguments and #hex anywhere, with presentations", () => {
  const text = "$color[#5865F2]$addContainer[x;Red]$editRoleColors[g;r;16711680;#0f0]$send[#abc]$send[Red]$send[123]"
  const d = ds(text)
  const colors = documentColors(d)
  const at = (c: (typeof colors)[number]) => text.slice(c.range.start.character, c.range.end.character)
  expect(colors.map(at)).toEqual(["#5865F2", "Red", "16711680", "#0f0", "#abc"])
  expect(colors[0]?.color).toEqual({ red: 0x58 / 255, green: 0x65 / 255, blue: 0xf2 / 255, alpha: 1 })
  expect(colors[2]?.color).toMatchObject({ red: 1, green: 0, blue: 0 })
  const blue = { red: 0, green: 0, blue: 1, alpha: 1 }
  expect(colorPresentations(d, blue, (colors[0] as any).range).map((p) => p.label)).toEqual(["#0000FF"])
  expect(colorPresentations(d, blue, (colors[3] as any).range).map((p) => p.label)).toEqual(["#0000ff"])
  expect(colorPresentations(d, blue, (colors[2] as any).range).map((p) => p.label)).toEqual(["255", "#0000FF"])
  expect(colorPresentations(d, blue, (colors[1] as any).range).map((p) => p.label)).toEqual(["#0000FF", "255"])
  const ts = doc("file:///c.ts", 'x = { code: "$color[#ff0000]$color[\\x23ff0000]" }')
  expect(documentColors(ts)).toHaveLength(1)
})

test("hover explains $! and $# flags and condition operators", () => {
  const text = "$!#round[1] $if[$get[a] <= 2 || !b;x]"
  const d = ds(text)
  expect(hover(d, pos(text, "!#"))?.contents.value).toContain("outputs nothing")
  expect(hover(d, pos(text, "#r"))?.contents.value).toContain("stops the command quietly")
  expect(hover(d, pos(text, "round"))?.contents.value).toContain("$round[")
  const le = hover(d, pos(text, "<="))
  expect(le?.contents.value).toContain("less than or equal")
  expect(le?.range).toEqual({ start: pos(text, "<="), end: pos(text, "<=", 2) })
  expect(hover(d, pos(text, "||", 1))?.contents.value).toContain("or")
  expect(hover(d, pos(text, "!b"))?.contents.value).toContain("not")
  expect(hover(ds("$send[a == b]"), { line: 0, character: 8 })).toBeNull()
})

test("events next to code: hover, diagnostics, quick fix and completion", () => {
  const text = 'export default [\n  { type: "guildMemberAdd", code: "hi" },\n  { type: "messageCreat", code: "x" },\n]'
  const d = doc("file:///e.ts", text)
  const h = hover(d, pos(text, "guildMember", 3))
  expect(h?.contents.value).toContain("GUILD_MEMBER_ADD")
  expect(h?.contents.value).toContain("`GuildMembers`")
  const list = diagnostics(d)
  expect(list.map((x) => [x.code, x.severity])).toEqual([["unknown-event", 2]])
  expect(list[0]?.range).toEqual({ start: pos(text, "messageCreat"), end: pos(text, "messageCreat", 12) })
  const [fix] = codeActions(d, list)
  expect(fix?.title).toBe("Replace with `messageCreate`")
  expect(apply(text, fix as any)).toContain('type: "messageCreate"')
  const items = completion(d, pos(text, "guildMember", 2))
  expect(items.map((i) => i.label)).toEqual(expect.arrayContaining(["messageCreate", "interactionCreate", "guild"]))
  expect((items[0] as any).textEdit.range).toEqual({ start: pos(text, "guildMember"), end: pos(text, '", code: "hi') })
  expect(diagnostics(doc("file:///s.ts", '({ type: "guild", code: "x" }, { type: "nope" })'))).toEqual([])
})

test("true and false complete in boolean arguments", () => {
  const text = "$addContainer[x;#fff;"
  const items = completion(ds(text), { line: 0, character: text.length })
  expect(items.map((i) => i.label)).toEqual(["true", "false"])
})

test("document symbols: local functions, and in TS/JS each code: named by its object", () => {
  const text =
    'export default [\n  { name: "ping", code: "$fn[greet;hi;who]pong" },\n  { type: "messageCreate", code: "x" },\n]'
  const symbols = documentSymbols(doc("file:///s.ts", text))
  expect(symbols.map((s) => [s.name, s.kind, s.children?.map((c) => c.name)])).toEqual([
    ["ping", 12, ["greet"]],
    ["messageCreate", 24, []],
  ])
  expect(symbols[0]?.selectionRange).toEqual({ start: pos(text, "ping"), end: pos(text, "ping", 4) })
  expect(symbols[0]?.children?.[0]?.detail).toBe("$fn [who]")
  expect(documentSymbols(ds("$localFunction[a;x]\n$fn[b;y]")).map((s) => s.name)).toEqual(["a", "b"])
})

test("rename variables and local functions within one code region", () => {
  const text = 'a = { code: "$let[n;1]$get[n]$letSum[n;2]" }\nb = { code: "$get[n]" }'
  const d = doc("file:///r.ts", text)
  expect(prepareRename(d, pos(text, "n;1"))).toEqual({
    range: { start: pos(text, "n;1"), end: pos(text, "n;1", 1) },
    placeholder: "n",
  })
  const edit = rename(d, pos(text, "n]"), "count")
  expect(apply(text, { edit } as any)).toBe(
    'a = { code: "$let[count;1]$get[count]$letSum[count;2]" }\nb = { code: "$get[n]" }',
  )
  const fns = "$fn[greet;Hi $get[who];who]$call[greet;x]$callLocalFunction[greet]"
  const f = ds(fns)
  expect(apply(fns, { edit: rename(f, pos(fns, "greet]"), "hello") } as any)).toBe(
    "$fn[hello;Hi $get[who];who]$call[hello;x]$callLocalFunction[hello]",
  )
  expect(apply(fns, { edit: rename(f, pos(fns, "who]"), "name") } as any)).toBe(
    "$fn[greet;Hi $get[name];name]$call[greet;x]$callLocalFunction[greet]",
  )
  expect(prepareRename(d, pos(text, "let"))).toBeNull()
  expect(prepareRename(ds("$loop[2;$get[i];i]"), { line: 0, character: 13 })).toBeNull()
  expect(() => rename(f, pos(fns, "greet]"), "bad name")).toThrow()
})

test("go to definition opens an extension's source at its name", async () => {
  const dir = tempDir("lsp-def-")
  writeFileSync(
    join(dir, "defs.mjs"),
    'const run = () => 1\nexport default [\n  { name: "$lspDefOne", run },\n  {\n    "name": \'$lspDefTwo\', run },\n]\n',
  )
  const result = await loadExtensions(["./defs.mjs"], dir)
  expect(result.loaded).toEqual(["./defs.mjs"])
  expect(meta.get("$lspDefOne")?.file).toBe(join(dir, "defs.mjs"))
  const text = "$lspDefOne $lspDefTwo"
  const one = definition(ds(text), pos(text, "DefOne"))
  expect(one).toEqual({
    uri: pathToFileURL(join(dir, "defs.mjs")).href,
    range: { start: { line: 2, character: 11 }, end: { line: 2, character: 21 } },
  })
  expect(definition(ds(text), pos(text, "DefTwo"))?.range.start).toEqual({ line: 4, character: 13 })
  expect(definition(ds("$round[1]"), { line: 0, character: 2 })).toBeNull()
})

test("functionList describes every known function", () => {
  const list = functionList()
  const round = list.find((f) => f.name === "$round")
  expect(round).toMatchObject({
    module: expect.any(String),
    args: [{ kind: "number" }, { kind: "number", optional: true }],
  })
  const logger = list.find((f) => f.name === "$logger")
  expect(logger?.args[0]?.values).toContain("Debug")
  expect(list.find((f) => f.name === "$function")?.tier).toBe("unsafe")
  expect(list.length).toBe(meta.size)
})

test("a fresh load reads an extension's file again; resetFunctions forgets extensions", async () => {
  const dir = tempDir("lsp-reload-")
  const file = join(dir, "re.mjs")
  writeFileSync(file, 'export default [{ name: "$lspReloadA", run: () => 1 }]\n')
  await loadExtensions(["./re.mjs"], dir)
  writeFileSync(file, 'export default [{ name: "$lspReloadB", run: () => 1 }]\n')
  resetFunctions()
  expect(meta.has("$lspReloadA")).toBe(false)
  expect(meta.has("$round")).toBe(true)
  const result = await loadExtensions(["./re.mjs"], dir, { fresh: true })
  expect(result.loaded).toEqual(["./re.mjs"])
  expect(meta.has("$lspReloadB")).toBe(true)
  expect(codes(diagnostics(ds("$lspReloadB $lspReloadA")))).toEqual(["unknown-function"])
})

test("workspaceFiles reads source files, skipping dependencies, output, hidden folders and big files", async () => {
  const dir = tempDir("lsp-scan-")
  for (const sub of ["src", "node_modules/x", "dist", ".git", ".hidden"]) mkdirSync(join(dir, sub), { recursive: true })
  for (const f of [
    "a.ds",
    "src/b.ts",
    "src/c.jsx",
    "src/d.d.ts",
    "src/e.txt",
    "node_modules/x/f.js",
    "dist/g.js",
    ".git/h.js",
    ".hidden/i.ds",
  ])
    writeFileSync(join(dir, f), "x")
  writeFileSync(join(dir, "src/big.js"), "x".repeat(2000))
  const found: string[] = []
  for await (const f of workspaceFiles([dir], { maxBytes: 1000 }))
    found.push(relative(dir, f.path).split(sep).join("/"))
  expect(found.sort()).toEqual(["a.ds", "src/b.ts", "src/c.jsx"])
  const capped: string[] = []
  let limited = 0
  for await (const f of workspaceFiles([dir], { maxFiles: 2, onLimit: () => limited++ })) capped.push(f.path)
  expect([capped.length, limited]).toEqual([2, 1])
  for await (const _ of workspaceFiles([dir], { maxBytes: 1000, maxFiles: 3, onLimit: () => limited++ }));
  expect(limited).toBe(1)
  expect(scanned(join(dir, "src/b.ts"), dir)).toBe(true)
  expect(scanned(join(dir, "node_modules/x/f.js"), dir)).toBe(false)
  expect(scanned(join(dir, "src/d.d.ts"), dir)).toBe(false)
})

test("cachedFiles reads a file again only when it changes", async () => {
  const dir = tempDir("lsp-cache-")
  writeFileSync(join(dir, "a.ds"), "one")
  writeFileSync(join(dir, "b.ds"), "two")
  const reads: string[] = []
  const get = cachedFiles(
    (_, text) => text.toUpperCase(),
    (path, max) => {
      reads.push(relative(dir, path))
      return readSource(path, max)
    },
  )
  const all = async () => {
    const out: string[] = []
    for await (const f of workspaceFiles([dir], {}, get)) out.push(f.text)
    return out
  }
  expect(await all()).toEqual(["ONE", "TWO"])
  expect(await all()).toEqual(["ONE", "TWO"])
  expect(reads).toEqual(["a.ds", "b.ds"])
  writeFileSync(join(dir, "b.ds"), "six")
  utimesSync(join(dir, "b.ds"), new Date(), new Date(Date.now() + 60_000))
  expect(await all()).toEqual(["ONE", "SIX"])
  expect(reads).toEqual(["a.ds", "b.ds", "b.ds"])
  get.clear()
  await all()
  expect(reads).toHaveLength(5)
})

const frame = (body: string) => `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
const rpc = (msg: object) => frame(JSON.stringify({ jsonrpc: "2.0", ...msg }))
type Wait = { until: (m: any) => boolean }

const session = async (input: (string | Wait | (() => string))[]) => {
  const proc = Bun.spawn(["bun", `${import.meta.dir}/../src/main.ts`], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const messages: any[] = []
  let buf = Buffer.alloc(0)
  const reading = (async () => {
    for await (const chunk of proc.stdout) {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const head = buf.indexOf("\r\n\r\n")
        const length = Number(/Content-Length: (\d+)/.exec(buf.subarray(0, head).toString())?.[1])
        if (head < 0 || buf.length < head + 4 + length) break
        messages.push(JSON.parse(buf.subarray(head + 4, head + 4 + length).toString()))
        buf = buf.subarray(head + 4 + length)
      }
    }
  })()
  for (const part of input) {
    if (typeof part === "object") {
      for (const end = Date.now() + 5000; !messages.some(part.until); await Bun.sleep(10))
        if (Date.now() > end) {
          proc.kill()
          throw new Error(`timed out waiting: ${JSON.stringify(messages)}`)
        }
      continue
    }
    proc.stdin.write(typeof part === "function" ? part() : part)
    await proc.stdin.flush()
    await Bun.sleep(20)
  }
  proc.stdin.end()
  await reading
  await proc.exited
  return messages
}

const reply = (id: number) => ({ until: (m: any) => m.id === id })
const result = (messages: any[], id: number) => messages.find((m) => m.id === id)?.result
const open = (uri: string, text: string, languageId = "defeatscript") =>
  rpc({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId, version: 1, text } } })
const end = [rpc({ id: 999, method: "shutdown" }), reply(999), rpc({ method: "exit" })]
const published = (messages: any[], uri: string) =>
  messages.filter((m) => m.method === "textDocument/publishDiagnostics" && m.params.uri === uri)

test("workspace symbols pick up changed and watched files", async () => {
  const dir = tempDir("lsp-symbols-")
  mkdirSync(join(dir, "commands"))
  const file = join(dir, "commands", "pong.js")
  writeFileSync(file, 'export default { name: "pong", code: "hi" }\n')
  const query = (id: number) => rpc({ id, method: "workspace/symbol", params: { query: "" } })
  const messages = await session([
    rpc({ id: 1, method: "initialize", params: { rootUri: pathToFileURL(dir).href, capabilities: {} } }),
    reply(1),
    query(2),
    reply(2),
    () => {
      writeFileSync(file, 'export default { name: "pang", code: "hi" }\n')
      utimesSync(file, new Date(), new Date(Date.now() + 60_000))
      return query(3)
    },
    reply(3),
    () => {
      writeFileSync(join(dir, "commands", "ping.ds"), "hi")
      return rpc({
        method: "workspace/didChangeWatchedFiles",
        params: { changes: [{ uri: pathToFileURL(join(dir, "commands", "ping.ds")).href, type: 1 }] },
      })
    },
    query(4),
    reply(4),
    ...end,
  ])
  const names = (id: number) => result(messages, id).map((x: any) => x.name)
  expect(names(2)).toEqual(["pong"])
  expect(names(3)).toEqual(["pang"])
  expect(names(4)).toEqual(["ping", "pang"])
})

test("the server advertises the new capabilities and answers their requests", async () => {
  const text = "$sendd[x]\n$if[a == b;\n  $color[#fff];\n  no\n]"
  const uri = "file:///p.ds"
  const td = { textDocument: { uri } }
  const messages = await session([
    rpc({
      id: 1,
      method: "initialize",
      params: { capabilities: { textDocument: { rename: { prepareSupportDefaultBehavior: 1 } } } },
    }),
    reply(1),
    open(uri, text),
    rpc({ id: 2, method: "textDocument/foldingRange", params: td }),
    rpc({ id: 3, method: "textDocument/semanticTokens/full", params: td }),
    rpc({ id: 4, method: "textDocument/documentColor", params: td }),
    rpc({ id: 5, method: "textDocument/documentSymbol", params: td }),
    rpc({ id: 6, method: "textDocument/prepareRename", params: { ...td, position: { line: 0, character: 0 } } }),
    rpc({ id: 7, method: "defeatscript/functions" }),
    {
      until: (m) => m.method === "textDocument/publishDiagnostics" && m.params.uri === uri,
    },
    reply(7),
    ...end,
  ])
  const caps = result(messages, 1).capabilities
  expect(caps.codeActionProvider).toEqual({ codeActionKinds: ["quickfix"] })
  expect(caps.foldingRangeProvider).toBe(true)
  expect(caps.semanticTokensProvider).toEqual({ legend: { tokenTypes, tokenModifiers }, full: true, range: true })
  expect(caps.colorProvider).toBe(true)
  expect(caps.documentSymbolProvider).toBe(true)
  expect(caps.renameProvider).toEqual({ prepareProvider: true })
  expect(caps.executeCommandProvider).toBeUndefined()
  expect(result(messages, 2)).toEqual([{ startLine: 1, endLine: 3 }])
  expect(result(messages, 3).data.length).toBeGreaterThan(0)
  expect(result(messages, 4)).toHaveLength(1)
  expect(result(messages, 5)).toEqual([])
  expect(result(messages, 6)).toEqual({ defaultBehavior: true })
  expect(result(messages, 7).find((f: any) => f.name === "$round").args[0]).toEqual({ kind: "number" })
  const diags = published(messages, uri).at(-1).params.diagnostics
  expect(diags.map((x: any) => x.code)).toEqual(["unknown-function"])
  const fixes = await session([
    rpc({ id: 1, method: "initialize", params: {} }),
    reply(1),
    open(uri, text),
    rpc({
      id: 2,
      method: "textDocument/codeAction",
      params: { ...td, range: diags[0].range, context: { diagnostics: diags } },
    }),
    reply(2),
    ...end,
  ])
  expect(result(fixes, 2)[0].title).toBe("Did you mean `$send`?")
})

test("semantic tokens are left to TypeScript in TS/JS files", async () => {
  const uri = "file:///t.ts"
  const messages = await session([
    rpc({ id: 1, method: "initialize", params: {} }),
    reply(1),
    open(uri, 'import "@bydefeat/defeatscript"; x = { code: "$round[1]" }', "typescript"),
    rpc({ id: 2, method: "textDocument/semanticTokens/full", params: { textDocument: { uri } } }),
    rpc({ id: 3, method: "textDocument/documentColor", params: { textDocument: { uri } } }),
    reply(3),
    ...end,
  ])
  expect(result(messages, 2)).toBeNull()
  expect(result(messages, 3)).toEqual([])
})

test("feature toggles turn features off, and a missing features object means the defaults", async () => {
  const uri = "file:///t.ds"
  const td = { textDocument: { uri } }
  const off = Object.fromEntries(
    [
      "diagnostics",
      "completion",
      "hover",
      "signatureHelp",
      "folding",
      "semanticTokens",
      "colors",
      "quickFixes",
      "variables",
    ].map((k) => [k, false]),
  )
  const text = "$let[zz;1]$sendd[x]$color[#fff]\n$if[a;\nb]"
  const at = { ...td, position: { line: 0, character: 2 } }
  const messages = await session([
    rpc({
      id: 1,
      method: "initialize",
      params: { initializationOptions: { features: { ...off, workspaceDiagnostics: false } } },
    }),
    reply(1),
    open(uri, text),
    rpc({ id: 2, method: "textDocument/completion", params: at }),
    rpc({ id: 3, method: "textDocument/hover", params: at }),
    rpc({ id: 4, method: "textDocument/signatureHelp", params: at }),
    rpc({ id: 5, method: "textDocument/foldingRange", params: td }),
    rpc({ id: 6, method: "textDocument/semanticTokens/full", params: td }),
    rpc({ id: 7, method: "textDocument/documentColor", params: td }),
    rpc({ id: 8, method: "textDocument/codeAction", params: { ...td, range: at, context: { diagnostics: [] } } }),
    reply(8),
    rpc({
      method: "workspace/didChangeConfiguration",
      params: { settings: { defeatscript: { features: { variables: false } } } },
    }),
    { until: (m) => published([m], uri).some((x) => x.params.diagnostics.length === 1) },
    rpc({ method: "workspace/didChangeConfiguration", params: { settings: { defeatscript: {} } } }),
    { until: (m) => published([m], uri).some((x) => x.params.diagnostics.length === 2) },
    rpc({ id: 9, method: "textDocument/foldingRange", params: td }),
    reply(9),
    ...end,
  ])
  expect(published(messages, uri)[0].params.diagnostics).toEqual([])
  for (const id of [2, 3, 4, 6]) expect(result(messages, id)).toBeNull()
  for (const id of [5, 7, 8]) expect(result(messages, id)).toEqual([])
  expect(result(messages, 9)).toEqual([{ startLine: 1, endLine: 2 }])
})

test("workspace diagnostics: closed files are checked from disk, updated and cleared on watched-file events", async () => {
  const dir = tempDir("lsp-ws-")
  mkdirSync(join(dir, "src"))
  mkdirSync(join(dir, "commands"))
  mkdirSync(join(dir, "node_modules"))
  const sibling = `${dir}2`
  mkdirSync(sibling)
  dirs.push(sibling)
  writeFileSync(join(dir, "commands", "cmd.ts"), 'export default { code: "$sendd[1]" }\n')
  writeFileSync(join(dir, "src", "plain.ts"), "export const x = 1\n")
  writeFileSync(join(dir, "src", "other.ts"), 'export const v = { type: "validation", code: "$sendd" }\n')
  writeFileSync(join(dir, "src", "ds.ts"), 'export * from "@bydefeat/defeatscript"\n')
  writeFileSync(
    join(dir, "src", "bot.ts"),
    'import { DefeatClient } from "./ds.js"\nexport default { code: "$sendd" }\n',
  )
  writeFileSync(join(dir, "node_modules", "dep.ds"), "$sendd")
  writeFileSync(join(dir, "ok.ds"), "$round[1]")
  writeFileSync(join(sibling, "out.ds"), "$sendd")
  const cmd = pathToFileURL(join(dir, "commands", "cmd.ts")).href
  const bot = pathToFileURL(join(dir, "src", "bot.ts")).href
  const out = pathToFileURL(join(sibling, "out.ds")).href
  const has = (uri: string, n: number) => ({
    until: (m: any) => published([m], uri).some((x) => x.params.diagnostics.length === n),
  })
  const messages = await session([
    rpc({
      id: 1,
      method: "initialize",
      params: {
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: "ws" }],
        capabilities: { workspace: { didChangeWatchedFiles: { dynamicRegistration: true } } },
        initializationOptions: { features: { workspaceDiagnostics: true } },
      },
    }),
    reply(1),
    rpc({ method: "initialized", params: {} }),
    has(cmd, 1),
    has(bot, 1),
    { until: (m) => m.method === "client/registerCapability" },
    () => {
      writeFileSync(join(dir, "commands", "cmd.ts"), 'export default { code: "$send[1]" }\n')
      return rpc({ method: "workspace/didChangeWatchedFiles", params: { changes: [{ uri: cmd, type: 2 }] } })
    },
    has(cmd, 0),
    rpc({ method: "workspace/didChangeWatchedFiles", params: { changes: [{ uri: out, type: 2 }] } }),
    () => {
      writeFileSync(join(dir, "commands", "cmd.ts"), 'export default { code: "$sendd[2]" }\n')
      return rpc({ method: "workspace/didChangeWatchedFiles", params: { changes: [{ uri: cmd, type: 2 }] } })
    },
    has(cmd, 1),
    rpc({ method: "workspace/didChangeWatchedFiles", params: { changes: [{ uri: cmd, type: 3 }] } }),
    has(cmd, 0),
    ...end,
  ])
  const uris = new Set(messages.filter((m) => m.method === "textDocument/publishDiagnostics").map((m) => m.params.uri))
  expect([...uris].sort()).toEqual([bot, cmd].sort())
  const watch = messages.find((m) => m.method === "client/registerCapability")
  expect(watch.params.registrations[0].method).toBe("workspace/didChangeWatchedFiles")
})

test("disk diagnostics follow the client's own URI spelling on delete and open", async () => {
  const dir = tempDir("lsp-uri@")
  mkdirSync(join(dir, "commands"))
  const write = (name: string) => writeFileSync(join(dir, "commands", name), 'export default { code: "$sendd" }\n')
  write("a.ts")
  write("b.ts")
  const server = (name: string) => pathToFileURL(join(dir, "commands", name)).href
  const client = (name: string) => server(name).replaceAll("@", "%40")
  const has = (uri: string, n: number) => ({
    until: (m: any) => published([m], uri).some((x) => x.params.diagnostics.length === n),
  })
  const config = (on: boolean) =>
    rpc({
      method: "workspace/didChangeConfiguration",
      params: { settings: { defeatscript: { features: { workspaceDiagnostics: on } } } },
    })
  const messages = await session([
    rpc({
      id: 1,
      method: "initialize",
      params: {
        workspaceFolders: [{ uri: pathToFileURL(dir).href.replaceAll("@", "%40"), name: "ws" }],
        initializationOptions: { features: { workspaceDiagnostics: true } },
      },
    }),
    reply(1),
    rpc({ method: "initialized", params: {} }),
    has(server("a.ts"), 1),
    has(server("b.ts"), 1),
    rpc({ method: "workspace/didChangeWatchedFiles", params: { changes: [{ uri: client("a.ts"), type: 3 }] } }),
    has(server("a.ts"), 0),
    open(client("b.ts"), 'import "@bydefeat/defeatscript"\nexport default { code: "$sendd" }\n', "typescript"),
    has(client("b.ts"), 1),
    config(false),
    rpc({
      id: 2,
      method: "textDocument/hover",
      params: { textDocument: { uri: client("b.ts") }, position: { line: 0, character: 0 } },
    }),
    reply(2),
    ...end,
  ])
  expect(published(messages, server("b.ts")).map((m) => m.params.diagnostics.length)).toEqual([1])
})

test("the server watches source files once initialized, with workspace diagnostics off", async () => {
  const messages = await session([
    rpc({
      id: 1,
      method: "initialize",
      params: { capabilities: { workspace: { didChangeWatchedFiles: { dynamicRegistration: true } } } },
    }),
    reply(1),
    rpc({ method: "initialized", params: {} }),
    { until: (m) => m.method === "client/registerCapability" },
    ...end,
  ])
  expect(messages.find((m) => m.method === "client/registerCapability").params.registrations[0].method).toBe(
    "workspace/didChangeWatchedFiles",
  )
})

test("an open file is checked again once a local module it imports starts using DefeatScript", async () => {
  const dir = tempDir("lsp-reexport-")
  const lib = join(dir, "lib.ts")
  writeFileSync(lib, "export const x = 1\n")
  const bot = pathToFileURL(join(dir, "bot.ts")).href
  const has = (n: number) => ({
    until: (m: any) => published([m], bot).some((x) => x.params.diagnostics.length === n),
  })
  await session([
    rpc({ id: 1, method: "initialize", params: { workspaceFolders: [{ uri: pathToFileURL(dir).href, name: "ws" }] } }),
    reply(1),
    open(bot, 'import { x } from "./lib"\nexport default { code: "$sendd" }\n', "typescript"),
    has(0),
    () => {
      writeFileSync(lib, 'export * from "@bydefeat/defeatscript"\n')
      return rpc({
        method: "workspace/didChangeWatchedFiles",
        params: { changes: [{ uri: pathToFileURL(lib).href, type: 2 }] },
      })
    },
    has(1),
    ...end,
  ])
})

test("workspace/executeCommand reloads extensions from disk", async () => {
  const dir = tempDir("lsp-cmd-")
  const file = join(dir, "ext.mjs")
  writeFileSync(file, 'export default [{ name: "$lspCmdOld", run: () => 1 }]\n')
  const uri = "file:///x.ds"
  const messages = await session([
    rpc({
      id: 1,
      method: "initialize",
      params: { rootUri: pathToFileURL(dir).href, initializationOptions: { extensions: ["./ext.mjs"] } },
    }),
    reply(1),
    open(uri, "$lspCmdNew $lspCmdOld"),
    { until: (m) => published([m], uri).some((x) => x.params.diagnostics.length === 1) },
    () => {
      writeFileSync(file, 'export default [{ name: "$lspCmdNew", run: () => 1 }]\n')
      return rpc({ id: 2, method: "workspace/executeCommand", params: { command: "defeatscript.reloadExtensions" } })
    },
    reply(2),
    rpc({ id: 3, method: "workspace/executeCommand", params: { command: "defeatscript.allowUnsafe" } }),
    reply(3),
    ...end,
  ])
  expect(result(messages, 2)).toEqual({ loaded: ["./ext.mjs"], failed: [] })
  const last = published(messages, uri).at(-1).params.diagnostics
  expect(last.map((x: any) => x.message)).toEqual([expect.stringContaining("$lspCmdOld")])
  expect(messages.find((m) => m.id === 3)?.error).toBeDefined()
})

test("an open JS/TS file that does not use DefeatScript gets no diagnostics, hover or outline", async () => {
  const plain = "file:///plain.ts"
  const uses = "file:///uses.ts"
  const body = 'export default { type: "validation", code: "$sendd" }'
  const messages = await session([
    rpc({ id: 1, method: "initialize", params: {} }),
    reply(1),
    open(plain, body, "typescript"),
    open(uses, `import "@bydefeat/defeatscript"\n${body}`, "typescript"),
    rpc({ id: 2, method: "textDocument/documentSymbol", params: { textDocument: { uri: plain } } }),
    rpc({
      id: 3,
      method: "textDocument/hover",
      params: { textDocument: { uri: plain }, position: { line: 0, character: 25 } },
    }),
    rpc({ id: 4, method: "textDocument/documentSymbol", params: { textDocument: { uri: uses } } }),
    { until: (m) => published([m], uses).length > 0 },
    reply(4),
    ...end,
  ])
  expect(published(messages, plain).map((m) => m.params.diagnostics)).toEqual([[]])
  expect(codes(published(messages, uses).at(-1).params.diagnostics).sort()).toEqual([
    "unknown-event",
    "unknown-function",
  ])
  expect(result(messages, 2)).toEqual([])
  expect(result(messages, 3)).toBeNull()
  expect(result(messages, 4)).toHaveLength(1)
})

test("extensions resolve from every workspace folder, and a bad root URI does not break initialize", async () => {
  const first = tempDir("lsp-root-a-")
  const second = tempDir("lsp-root-b-")
  writeFileSync(join(second, "ext.mjs"), 'export default [{ name: "$lspSecondRoot", run: () => 1 }]\n')
  const uri = "file:///m.ds"
  const messages = await session([
    rpc({
      id: 1,
      method: "initialize",
      params: {
        workspaceFolders: [
          { uri: pathToFileURL(first).href, name: "a" },
          { uri: pathToFileURL(second).href, name: "b" },
        ],
        initializationOptions: { extensions: ["./ext.mjs"] },
      },
    }),
    reply(1),
    open(uri, "$lspSecondRoot"),
    { until: (m) => published([m], uri).some((x) => x.params.diagnostics.length === 0) },
    rpc({ id: 2, method: "initialize", params: { rootUri: "file:///a%2Fb" } }),
    reply(2),
    ...end,
  ])
  expect(messages.some((m) => m.method === "window/logMessage" && m.params.message.includes("could not load"))).toBe(
    false,
  )
  expect(result(messages, 2)?.capabilities).toBeDefined()
})

const formatted = (d: ReturnType<typeof doc>, options = { tabSize: 2, insertSpaces: true }) =>
  apply(d.text, { edit: { changes: { [d.uri]: formatting(d, options) } } })

test("formatting indents conditions and comments by nesting and leaves text alone", () => {
  const text = [
    "$if[",
    "      $get[a] == 1 &&   ",
    '\t$get[b] == "x   y"',
    ";  hi  ",
    "      there]",
    "$c[",
    "      note   ",
    "  ]",
    "$if[$x==1;",
    "   $if[",
    " $get[y] > 2",
    " ;yes \\",
    "  ]]",
  ].join("\n")
  const once = formatted(ds(text))
  expect(once).toBe(
    [
      "$if[",
      "  $get[a] == 1 &&",
      '  $get[b] == "x   y"',
      "  ;  hi  ",
      "      there]",
      "$c[",
      "  note",
      "]",
      "$if[$x==1;",
      "   $if[",
      "    $get[y] > 2",
      "    ;yes \\",
      "  ]]",
    ].join("\n"),
  )
  expect(formatting(ds(once), { tabSize: 2, insertSpaces: true })).toEqual([])
  expect(formatted(ds("$if[\n$a==1\n;x]"), { tabSize: 4, insertSpaces: false })).toBe("$if[\n\t$a==1\n\t;x]")
  const quoted = '$if["a\n   b" ==\n   c;x]'
  expect(formatted(ds(quoted))).toBe('$if["a\n   b" ==\n  c;x]')
  const escaped = "$if[a\\\n   b == c;x]"
  expect(formatting(ds(escaped), { tabSize: 2, insertSpaces: true })).toEqual([])
  expect(formatting(ds("hello   \n    world\n$let[x;  a  \n  b]"))).toEqual([])
  expect(formatting(ds("$if[\n$a==1"))).toEqual([])
})

test("formatting in code strings keeps escapes and JS untouched and honours the range", () => {
  const text =
    'export default {\n    name: "ping",\n    code: `$if[\n$a == 1\n;yes]`,\n    other: "$if[\\n  $a==1;x]",\n}'
  const d = doc("file:///c.ts", text)
  expect(formatted(d)).toBe(
    'export default {\n    name: "ping",\n    code: `$if[\n      $a == 1\n      ;yes]`,\n    other: "$if[\\n  $a==1;x]",\n}',
  )
  expect(formatting(d, {}, { start: { line: 4, character: 0 }, end: { line: 4, character: 0 } })).toHaveLength(1)
  expect(formatting(d, {}, { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } })).toEqual([])
})

test("references and highlights of variables, stored variables and command names", () => {
  const text = "$let[n;1]$get[n] $setUserVar[xp;1]$getUserVar[xp]$getGlobalVar[xp]"
  const d = ds(text)
  expect(documentHighlights(d, pos(text, "n;1")).map((h) => h.range.start)).toEqual([pos(text, "n;1"), pos(text, "n]")])
  const at = nameTargetAt(d, pos(text, "xp;1"))
  expect(at?.target).toEqual({ kind: "stored", scope: "User", name: "xp" })
  expect(nameUses(d, at?.target as any).map((u) => u.range.start)).toEqual([pos(text, "xp;1"), pos(text, "xp]")])
  const js = 'export default { name: "ping", code: "$commandInfo[messageCreate;ping;name] $commandInfo[prefix;pong]" }'
  const j = doc("file:///c.ts", js)
  const cmd = nameTargetAt(j, pos(js, "ping"))
  expect(cmd?.target).toEqual({ kind: "command", type: "messageCreate", name: "ping" })
  expect(nameUses(j, cmd?.target as any).map((u) => [u.range.start, u.renamable])).toEqual([
    [pos(js, "ping"), true],
    [pos(js, "ping;name"), true],
  ])
  expect(nameUses(ds("$commandInfo[prefix;ping]"), { kind: "command", name: "ping" }, "ping")).toHaveLength(2)
  expect(documentHighlights(d, pos(text, "Var"))).toEqual([])
})

test("command names are told apart by command type", () => {
  const js =
    'export default [{ type: "messageCreate", name: "ping", code: "$commandInfo[interactionCreate;ping;name]" },' +
    ' { type: "interactionCreate", name: "ping", code: "$commandInfo[messageCreate;ping] $commandInfo[$get[t];ping]" }]'
  const j = doc("file:///c.ts", js)
  const message = nameTargetAt(j, pos(js, "ping"))
  expect(message?.target).toEqual({ kind: "command", type: "messageCreate", name: "ping" })
  const nth = (needle: string, n: number) => positionAt(js, js.split(needle, n + 1).join(needle).length)
  expect(nameUses(j, message?.target as any).map((u) => [u.range.start, u.renamable])).toEqual([
    [pos(js, "ping"), true],
    [nth("ping]", 0), true],
    [nth("ping]", 1), false],
  ])
  const slash = nameTargetAt(j, pos(js, "ping;name"))
  expect(slash?.target).toEqual({ kind: "command", type: "interactionCreate", name: "ping" })
  expect(nameUses(j, slash?.target as any).map((u) => u.range.start)).toEqual([
    nth("ping", 2),
    pos(js, "ping;name"),
    nth("ping]", 1),
  ])
  expect(documentHighlights(j, pos(js, "ping;name"))).toHaveLength(3)
  const file = ds("$commandInfo[messageCreate;ping] $commandInfo[interactionCreate;ping]")
  expect(nameUses(file, { kind: "command", type: "messageCreate", name: "ping" }, "ping")).toHaveLength(2)
  expect(nameUses(file, { kind: "command", type: "interactionCreate", name: "ping" }, "ping")).toHaveLength(1)
})

test("command symbols come from command files and named code objects", () => {
  const js = 'export default [{ name: "ping", code: "a", aliases: [] }, { type: "messageCreate", code: "b" }]'
  expect(commandSymbols(doc("file:///c.ts", js)).map((s) => [s.name, s.containerName])).toEqual([
    ["ping", "DefeatScript"],
    ["messageCreate", "messageCreate command"],
  ])
  expect(commandSymbols(ds("hi"), "hello")[0]?.location.range.start).toEqual({ line: 0, character: 0 })
  expect(commandSymbols(ds("hi"))).toEqual([])
  expect(matchesQuery("pingPong", "ppg")).toBe(true)
  expect(matchesQuery("ping", "gp")).toBe(false)
})

test("references, rename, workspace symbols and formatting across the workspace", async () => {
  const dir = tempDir("lsp-refs-")
  mkdirSync(join(dir, "commands"))
  writeFileSync(join(dir, "commands", "ping.ds"), "$setGlobalVar[hits;1]\n$commandInfo[prefix;pong;name]")
  writeFileSync(join(dir, "commands", "pong.js"), 'export default { name: "pong", code: "$getGlobalVar[hits]" }\n')
  writeFileSync(join(dir, "other.js"), 'const x = { name: "pong", code: "$getGlobalVar[hits]" }\n')
  const uri = pathToFileURL(join(dir, "commands", "main.ds")).href
  const text = "$getGlobalVar[hits]\n$if[\n$a==1;x]"
  const td = { textDocument: { uri } }
  const files = (list: any[]) => list.map((l: any) => relative(dir, fileURLToPath(l.uri)).split(sep).join("/")).sort()
  const messages = await session([
    rpc({ id: 1, method: "initialize", params: { rootUri: pathToFileURL(dir).href, capabilities: {} } }),
    reply(1),
    rpc({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "defeatscript", text } } }),
    rpc({ id: 2, method: "textDocument/references", params: { ...td, position: { line: 0, character: 15 } } }),
    reply(2),
    rpc({
      id: 3,
      method: "textDocument/rename",
      params: { ...td, position: { line: 0, character: 15 }, newName: "count" },
    }),
    reply(3),
    rpc({ id: 4, method: "workspace/symbol", params: { query: "p" } }),
    reply(4),
    rpc({ id: 5, method: "textDocument/formatting", params: { ...td, options: { tabSize: 2, insertSpaces: true } } }),
    rpc({ id: 6, method: "textDocument/documentHighlight", params: { ...td, position: { line: 0, character: 15 } } }),
    rpc({ id: 7, method: "textDocument/prepareRename", params: { ...td, position: { line: 0, character: 15 } } }),
    reply(7),
    rpc({
      method: "workspace/didChangeConfiguration",
      params: { settings: { defeatscript: { features: { formatting: false } } } },
    }),
    rpc({ id: 8, method: "textDocument/formatting", params: { ...td, options: { tabSize: 2, insertSpaces: true } } }),
    reply(8),
    rpc({ id: 9, method: "shutdown" }),
    reply(9),
    rpc({ method: "exit" }),
  ])
  const caps = result(messages, 1).capabilities
  expect([caps.referencesProvider, caps.documentHighlightProvider, caps.workspaceSymbolProvider]).toEqual([
    true,
    true,
    true,
  ])
  expect([caps.documentFormattingProvider, caps.documentRangeFormattingProvider]).toEqual([true, true])
  expect(files(result(messages, 2))).toEqual(["commands/main.ds", "commands/ping.ds", "commands/pong.js"])
  expect(Object.keys(result(messages, 3).changes)).toHaveLength(3)
  expect(
    Object.values(result(messages, 3).changes)
      .flat()
      .every((e: any) => e.newText === "count"),
  ).toBe(true)
  expect(
    result(messages, 4)
      .map((s: any) => s.name)
      .sort(),
  ).toEqual(["ping", "pong"])
  expect(result(messages, 5)).toEqual([
    { range: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } }, newText: "  " },
  ])
  expect(result(messages, 6)).toHaveLength(1)
  expect(result(messages, 7).placeholder).toBe("hits")
  expect(result(messages, 8)).toEqual([])
})
