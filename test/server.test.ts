import { afterAll, expect, test } from "bun:test"
import {
  completion,
  definition,
  diagnostics,
  doc,
  hover,
  inlayHints,
  offsetAt,
  positionAt,
  regions,
  signatureHelp,
} from "../src/server"

const pos = (text: string, needle: string, delta = 0) => positionAt(text, text.indexOf(needle) + delta)

test("diagnostics map spans to ranges and report every error", () => {
  const text = "hello\n$sendd[x] $round[abc]"
  const ds = diagnostics(doc("file:///a.ds", text))
  expect(ds.map((d) => d.message)).toEqual([
    expect.stringContaining("Unknown function $sendd"),
    expect.stringContaining("expects a number"),
  ])
  expect(ds[0]?.range).toEqual({ start: { line: 1, character: 0 }, end: { line: 1, character: 9 } })
  expect(ds[1]?.range.start).toEqual({ line: 1, character: 10 })
  expect(ds[0]?.message).not.toContain("(at ")
})

test("parse errors become a diagnostic", () => {
  const ds = diagnostics(doc("file:///a.ds", "$if[$round[1]"))
  expect(ds).toHaveLength(1)
  expect(ds[0]?.message).toContain("Unclosed [")
})

test("unsafe functions honour allowUnsafe", () => {
  const text = "$function[x;y]"
  expect(diagnostics(doc("file:///a.ds", text)).some((d) => d.message.includes("unsafe"))).toBe(true)
  expect(diagnostics(doc("file:///a.ds", text), true).some((d) => d.message.includes("unsafe"))).toBe(false)
})

test("extracts code literals from TS with offsets through JS escapes", () => {
  const text = [
    "export default [",
    '  { name: "a", code: "x\\n$sendd[1]" },',
    "  { name: 'b', code: `$round[q]` },",
    "  { name: 'c', code: `${dynamic}` },",
    "]",
  ].join("\n")
  const d = doc("file:///cmd.ts", text)
  expect(regions(d).map((r) => r.source)).toEqual(["x\n$sendd[1]", "$round[q]"])
  const ds = diagnostics(d)
  expect(ds).toHaveLength(2)
  expect(ds[0]?.range.start).toEqual(pos(text, "$sendd"))
  expect(ds[0]?.range.end).toEqual(pos(text, "$sendd[1]", 9))
  expect(ds[1]?.range.start).toEqual(pos(text, "$round"))
  expect(diagnostics(doc("untitled:1", "const code = 1", "typescript"))).toEqual([])
})

test("offsetAt and positionAt round trip", () => {
  const text = "ab\ncd\nef"
  for (let i = 0; i <= text.length; i++) expect(offsetAt(text, positionAt(text, i))).toBe(i)
})

test("completes functions with snippets", () => {
  const text = "hi $rou"
  const items = completion(doc("file:///a.ds", text), pos(text, "rou", 3))
  const round = items.find((i) => i.label === "$round")
  expect(round?.textEdit?.newText).toBe("\\$round[${1:number}]")
  expect(round?.textEdit?.range).toEqual({ start: { line: 0, character: 3 }, end: { line: 0, character: 7 } })
  expect(items.find((i) => i.label === "$ping")?.textEdit?.newText).toBe("\\$ping")
})

test("completes enum values inside enum args", () => {
  const text = "$fetch[a;b;"
  const items = completion(doc("file:///a.ds", "$logger[De"), { line: 0, character: 10 })
  expect(items.map((i) => i.label)).toContain("Debug")
  expect(items[0]?.textEdit.range.start).toEqual({ line: 0, character: 8 })
  expect(completion(doc("file:///a.ds", text), { line: 0, character: text.length })).toEqual([])
})

test("hover shows signature, tier and module", () => {
  const text = "x $round[1]"
  const h = hover(doc("file:///a.ds", text), pos(text, "round", 2))
  expect(h?.contents.value).toContain("$round[number")
  expect(h?.contents.value).toContain("Tier: safe")
  expect(h?.contents.value).toMatch(/Module: \w+/)
  expect(h?.range).toEqual({ start: { line: 0, character: 2 }, end: { line: 0, character: 8 } })
  expect(hover(doc("file:///a.ds", "plain"), { line: 0, character: 2 })).toBeNull()
})

test("signature help tracks the active parameter", () => {
  const text = "$if[$round[1;2];yes;"
  const s = signatureHelp(doc("file:///a.ds", text), { line: 0, character: text.length })
  expect(s?.signatures[0]?.label.startsWith("$if[")).toBe(true)
  expect(s?.activeParameter).toBe(2)
  const inner = signatureHelp(doc("file:///a.ds", text), pos(text, ";2", 1))
  expect(inner?.signatures[0]?.label.startsWith("$round[")).toBe(true)
  expect(inner?.activeParameter).toBe(1)
})

test("inlay hints name the arguments of calls with more than one argument", () => {
  const text = "$sendMessage[123;hi]\n$if[$x==1;yes;b]\n$round[1]\n$sendMessage[id;]"
  const hints = inlayHints(doc("file:///a.ds", text))
  expect(hints.map((h) => [h.label, h.position])).toEqual([
    ["id:", pos(text, "123")],
    ["content:", pos(text, "hi")],
    ["condition:", pos(text, "$x")],
    ["no:", pos(text, "b]")],
  ])
  expect(hints[0]).toMatchObject({ kind: 2, paddingRight: true })
  const range = { start: { line: 1, character: 0 }, end: { line: 1, character: 99 } }
  expect(inlayHints(doc("file:///a.ds", text), range).map((h) => h.label)).toEqual(["condition:", "no:"])
  const js = 'const a = { code: "$sendMessage[1;\\"x\\"]" }'
  expect(
    inlayHints(doc("file:///a.ts", `import "@bydefeat/defeatscript"\n${js}`)).map((h) => h.position.character),
  ).toEqual([js.indexOf("1"), js.indexOf("\\")])
})

test("go to definition of local functions", () => {
  const text = 'const a = { code: "$fn[greet;Hi $env[n];n]" }\nconst b = { code: "$call[greet;x]" }'
  const d = doc("file:///c.js", text)
  const loc = definition(d, pos(text, "greet;x", 2))
  expect(loc?.range.start).toEqual(pos(text, "greet"))
  expect(loc?.range.end).toEqual(pos(text, "greet", 5))
  expect(definition(d, pos(text, "Hi"))).toBeNull()
})

test("JS escapes, astral code points and CRLF continuations keep ranges aligned", () => {
  const text = 'const a = { code: "\\x41\\u{1F600}\\\r\n$sendd[1]" }'
  const d = doc("file:///e.ts", text)
  expect(regions(d)[0]?.source).toBe("A\u{1F600}$sendd[1]")
  expect(diagnostics(d)[0]?.range.start).toEqual(pos(text, "$sendd"))
  expect(regions(doc("file:///e.ts", 'x = { code: "\\u{110000}$round[1]" }'))[0]?.source).toBe("$round[1]")
})

test("signature help stays linear over a long run of backslashes", () => {
  const text = `$round[${"\\".repeat(60_000)}`
  const start = performance.now()
  expect(signatureHelp(doc("file:///a.ds", text), { line: 0, character: text.length })?.activeParameter).toBe(0)
  expect(performance.now() - start).toBeLessThan(300)
  expect(signatureHelp(doc("file:///a.ds", "$round[\\];"), { line: 0, character: 10 })?.activeParameter).toBe(1)
  expect(signatureHelp(doc("file:///a.ds", "$round[1\\\\];"), { line: 0, character: 11 })).toBeNull()
})

test("editing a big document keeps few parsed versions in memory", () => {
  const body = "$sendMessage[hello]\n".repeat(10_000)
  Bun.gc(true)
  const before = process.memoryUsage().heapUsed
  for (let k = 0; k < 40; k++) diagnostics(doc("file:///big.ds", body + k))
  Bun.gc(true)
  expect(process.memoryUsage().heapUsed - before).toBeLessThan(100e6)
})

test("offsetAt clamps a character past the line end to that line", () => {
  expect(offsetAt("ab\r\ncd", { line: 0, character: 99 })).toBe(2)
  expect(offsetAt("ab\ncd", { line: 0, character: 99 })).toBe(2)
  expect(offsetAt("ab\ncd", { line: 1, character: 99 })).toBe(5)
})

const frame = (body: string) => `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`

type Wait = { until: (m: any) => boolean }

const session = async (input: (string | Uint8Array | Wait)[], cmd = ["bun", `${import.meta.dir}/../src/main.ts`]) => {
  const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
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
    if (typeof part === "object" && "until" in part) {
      for (const end = Date.now() + 4000; !messages.some(part.until); await Bun.sleep(10))
        if (Date.now() > end) throw new Error(`timed out waiting: ${JSON.stringify(messages)}`)
      continue
    }
    proc.stdin.write(part)
    await proc.stdin.flush()
    await Bun.sleep(20)
  }
  proc.stdin.end()
  await reading
  return { code: await proc.exited, messages, stderr: await new Response(proc.stderr).text() }
}

const rpc = (msg: object) => frame(JSON.stringify({ jsonrpc: "2.0", ...msg }))
const logged = (text: string) => ({
  until: (m: any) => m.method === "window/logMessage" && m.params.message.includes(text),
})
const publishedFor = (uri: string, count: number) => ({
  until: (m: any) =>
    m.method === "textDocument/publishDiagnostics" && m.params.uri === uri && m.params.diagnostics.length === count,
})

test("framing counts bytes, survives bad messages and exits per shutdown state", async () => {
  const open = frame(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: { textDocument: { uri: "file:///a.ds", languageId: "defeatscript", text: "é😀 $sendd[x]" } },
    }),
  )
  const bytes = new TextEncoder().encode(open)
  const cut = open.indexOf("é") + 30
  const { code, messages } = await session([
    bytes.subarray(0, cut),
    bytes.subarray(cut),
    frame("{not json"),
    frame("null"),
    frame(JSON.stringify({ jsonrpc: "2.0", id: 7, result: null })),
    frame(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "toString" })),
    frame(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "shutdown" })),
    frame(JSON.stringify({ jsonrpc: "2.0", method: "exit" })),
  ])
  expect(messages[0].params.diagnostics[0].range.start).toEqual({ line: 0, character: 4 })
  expect(messages.slice(1).map((m) => m.error?.code ?? m.result)).toEqual([-32700, -32601, null])
  expect(code).toBe(0)
  expect((await session([frame(JSON.stringify({ jsonrpc: "2.0", method: "exit" }))])).code).toBe(1)
})

test("positions follow \\r line endings and stay fast on big files", () => {
  expect(positionAt("ab\rcd", 3)).toEqual({ line: 1, character: 0 })
  expect(offsetAt("ab\rcd", { line: 1, character: 1 })).toBe(4)
  expect(offsetAt("ab\rcd", { line: 0, character: 99 })).toBe(2)
  const big = "x\n".repeat(200_000)
  const start = performance.now()
  for (let i = 0; i < 20_000; i++) positionAt(big, i * 10)
  expect(performance.now() - start).toBeLessThan(1000)
  expect(positionAt(big, 399_999)).toEqual({ line: 199_999, character: 1 })
})

test("an open document over 1 MB is left alone until it shrinks", async () => {
  const uri = "file:///huge.ds"
  const change = (text: string) =>
    rpc({ method: "textDocument/didChange", params: { textDocument: { uri, version: 2 }, contentChanges: [{ text }] } })
  const { messages } = await session([
    rpc({ id: 1, method: "initialize", params: {} }),
    { until: (m) => m.id === 1 },
    rpc({
      method: "textDocument/didOpen",
      params: { textDocument: { uri, languageId: "defeatscript", text: `$sendd\n${"$c[x]\n".repeat(200_000)}` } },
    }),
    publishedFor(uri, 0),
    change("$sendd"),
    publishedFor(uri, 1),
  ])
  expect(
    messages.filter((m) => m.method === "textDocument/publishDiagnostics").map((m) => m.params.diagnostics.length),
  ).toEqual([0, 1])
})

test("unknown functions are warnings and deep nesting still ends in a diagnostic", () => {
  const ds = diagnostics(doc("file:///a.ds", "$createCanvas[a;1;1] $round[abc]"))
  expect(ds.map((d) => d.severity)).toEqual([2, 1])
  const deep = diagnostics(doc("file:///a.ds", "$if[".repeat(20_000)))
  expect(deep).toHaveLength(1)
  expect(deep[0]?.severity).toBe(1)
})

test("extension functions load from a module and stop being unknown", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { loadExtensions } = await import("../src/server")
  const dir = mkdtempSync(join(tmpdir(), "lsp-ext-"))
  try {
    const fn = (name: string) => `{ name: "${name}", description: "from a test", args: [], run: () => 1 }`
    writeFileSync(join(dir, "ext.mjs"), `export const ext = { name: "test-ext", functions: [${fn("$lspExtThing")}] }\n`)
    writeFileSync(
      join(dir, "factory.mjs"),
      `export let made = 0\nexport const definitions = () => { made++; return [${fn("$lspFactoryThing")}] }\n`,
    )
    writeFileSync(join(dir, "empty.mjs"), "export const x = 1\n")
    const d = doc("file:///a.ds", "$lspExtThing $lspFactoryThing")
    expect(diagnostics(d).map((x) => x.message)).toHaveLength(2)
    const result = await loadExtensions(["./ext.mjs", "./factory.mjs", "./empty.mjs", "no-such-package"], dir)
    expect(result.loaded).toEqual(["./ext.mjs", "./factory.mjs"])
    expect(result.failed.map((f) => f.specifier)).toEqual(["./empty.mjs", "no-such-package"])
    expect(diagnostics(d)).toEqual([])
    expect(hover(d, { line: 0, character: 3 })?.contents.value).toContain("test-ext")
    expect(completion(d, { line: 0, character: 2 })?.some((c) => c.label === "$lspFactoryThing")).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a module repeating a built-in's name keeps the built-in usable; a throwing export skips only itself", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { loadExtensions } = await import("../src/server")
  const dir = mkdtempSync(join(tmpdir(), "lsp-dup-"))
  try {
    const fn = (name: string, d: string) => `{ name: "${name}", description: "${d}", args: [], run: () => 1 }`
    writeFileSync(
      join(dir, "dup.mjs"),
      `const f = ${fn("$toUpperCase", "overridden")}\nexport const ext = { name: "dup", functions: [f] }\nexport const all = [f, ${fn("$lspDupThing", "x")}]\n`,
    )
    writeFileSync(
      join(dir, "partial.mjs"),
      `export const good = [${fn("$lspPartialThing", "ok")}]\nexport const definitions = () => { throw new Error("needs config") }\n`,
    )
    const result = await loadExtensions(["./dup.mjs", "./partial.mjs"], dir)
    expect(result.loaded).toEqual(["./dup.mjs", "./partial.mjs"])
    expect(result.failed).toEqual([
      { specifier: "./partial.mjs", error: "some exports were skipped: definitions: needs config" },
    ])
    const d = doc("file:///a.ds", "$toUpperCase $toLowerCase[b] $lspDupThing $lspPartialThing")
    expect(diagnostics(d).map((x) => x.message)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("initializationOptions.extensions loads functions from the workspace and republishes", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { pathToFileURL } = await import("node:url")
  const dir = mkdtempSync(join(tmpdir(), "lsp-init-"))
  try {
    writeFileSync(join(dir, "fns.mjs"), 'export default [{ name: "$lspInitThing", args: [], run: () => 1 }]\n')
    const { messages } = await session([
      rpc({
        id: 1,
        method: "initialize",
        params: {
          rootUri: pathToFileURL(dir).href,
          initializationOptions: { extensions: ["./fns.mjs", "./missing.mjs"] },
        },
      }),
      rpc({
        method: "textDocument/didOpen",
        params: { textDocument: { uri: "file:///b.ds", languageId: "defeatscript", text: "$lspInitThing" } },
      }),
      logged("missing.mjs"),
      publishedFor("file:///b.ds", 0),
      rpc({ id: 2, method: "shutdown" }),
      rpc({ method: "exit" }),
    ])
    const published = messages.filter((m) => m.method === "textDocument/publishDiagnostics")
    expect(published.at(-1)?.params.diagnostics).toEqual([])
    expect(messages.some((m) => m.method === "window/logMessage" && m.params.message.includes("missing.mjs"))).toBe(
      true,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ESM-only packages, subpath patterns and package folders load as extensions", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { loadExtensions } = await import("../src/server")
  const dir = mkdtempSync(join(tmpdir(), "lsp-esm-"))
  try {
    const fn = (name: string) => `export const fns = [{ name: "${name}", args: [], run: () => 1 }]\n`
    const pkg = join(dir, "node_modules", "@scope", "esm-only")
    mkdirSync(join(pkg, "lib"), { recursive: true })
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({
        name: "@scope/esm-only",
        type: "module",
        exports: { ".": { types: "./x.d.ts", import: "./index.js" }, "./extra/*": { import: "./lib/*.js" } },
      }),
    )
    writeFileSync(join(pkg, "index.js"), fn("$lspEsmThing"))
    writeFileSync(join(pkg, "lib", "more.js"), fn("$lspEsmSubThing"))
    mkdirSync(join(dir, "local"))
    writeFileSync(join(dir, "local", "package.json"), JSON.stringify({ name: "local", main: "main.mjs" }))
    writeFileSync(join(dir, "local", "main.mjs"), fn("$lspFolderThing"))
    mkdirSync(join(dir, "src"))
    const result = await loadExtensions(
      ["@scope/esm-only", "@scope/esm-only/extra/more", "../local", "@scope/esm-only/hidden"],
      join(dir, "src"),
    )
    expect(result.loaded).toEqual(["@scope/esm-only", "@scope/esm-only/extra/more", "../local"])
    expect(result.failed.map((f) => f.error)).toEqual([expect.stringContaining('"./hidden" is not exported')])
    expect(diagnostics(doc("file:///a.ds", "$lspEsmThing $lspEsmSubThing $lspFolderThing"))).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("code regions are found under quoted keys", () => {
  const text = `const a = { "code": "$round[1]" }\nconst b = { 'code' : '$round[2]' }\nconst c = { "mycode": "$round[3]" }`
  expect(regions(doc("file:///q.ts", text)).map((r) => r.source)).toEqual(["$round[1]", "$round[2]"])
})

test("didChangeConfiguration loads newly listed extensions and applies allowUnsafe", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { pathToFileURL } = await import("node:url")
  const dir = mkdtempSync(join(tmpdir(), "lsp-cfg-"))
  try {
    writeFileSync(join(dir, "fns.mjs"), 'export default [{ name: "$lspCfgThing", args: [], run: () => 1 }]\n')
    const { messages } = await session([
      rpc({ id: 1, method: "initialize", params: { rootUri: pathToFileURL(dir).href } }),
      rpc({
        method: "textDocument/didOpen",
        params: {
          textDocument: { uri: "file:///c.ds", languageId: "defeatscript", text: "$lspCfgThing $function[x;y]" },
        },
      }),
      rpc({
        method: "workspace/didChangeConfiguration",
        params: { settings: { defeatscript: { allowUnsafe: true, extensions: ["./fns.mjs"] } } },
      }),
      publishedFor("file:///c.ds", 0),
      rpc({ id: 2, method: "shutdown" }),
      rpc({ method: "exit" }),
    ])
    const published = messages.filter((m) => m.method === "textDocument/publishDiagnostics")
    expect(published[0]?.params.diagnostics).toHaveLength(2)
    expect(published.at(-1)?.params.diagnostics).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const tempDir = async (prefix: string) => {
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  return mkdtempSync(join(tmpdir(), prefix))
}

const remove = async (dir: string) => (await import("node:fs")).rmSync(dir, { recursive: true, force: true })

const BAD_FUNCTIONS = `let reads = 0
export const fns = [
  { name: "$zzBad", run() {}, args: 1 },
  { name: "$zzBadArg", run() {}, args: [{ kind: "nope" }] },
  { name: "$zzBadEnum", run() {}, args: [{ kind: "enum" }] },
  { name: "$zzThrows", run() {}, get args() { throw new Error("boom") } },
  { name: "$zzGood", description: "fine", args: [{ kind: "enum", values: ["a", "b"] }], run() {} },
]
export const flip = { name: "$zzFlip", run() {}, get args() { return reads++ ? 1 : [{ kind: "number" }] } }
`

test("a function with a bad shape is skipped with a warning and breaks neither checking nor completion", async () => {
  const { writeFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const { loadExtensions } = await import("../src/server")
  const dir = await tempDir("lsp-bad-")
  try {
    writeFileSync(join(dir, "bad.mjs"), BAD_FUNCTIONS)
    const result = await loadExtensions(["./bad.mjs"], dir)
    expect(result.loaded).toEqual(["./bad.mjs"])
    const error = result.failed[0]?.error
    expect(error).toContain("fns: $zzBad: args is not an array")
    expect(error).toContain("fns: $zzBadArg: argument 1 has no known kind")
    expect(error).toContain("fns: $zzBadEnum: argument 1: an enum argument needs values")
    expect(error).toContain("fns: $zzThrows: boom")
    const text = "$zzBad[1] $zzGood[a] $zzFlip[1] $zzThrows $zzGood[c] $round[x]"
    const d = doc("file:///a.ds", text)
    expect(diagnostics(d).map((x) => x.message)).toEqual([
      expect.stringContaining("Unknown function $zzBad"),
      expect.stringContaining("Unknown function $zzThrows"),
      expect.stringContaining("$zzGood expects one of a, b"),
      expect.stringContaining("$round expects a number"),
    ])
    const items = completion(d, pos(text, "zzGood", 2))
    expect(items.find((i) => i.label === "$zzGood")?.textEdit.newText).toBe("\\$zzGood[${1|a,b|}]")
    expect(items.find((i) => i.label === "$zzFlip")?.textEdit.newText).toBe("\\$zzFlip[${1:number}]")
    expect(items.find((i) => i.label === "$round")?.textEdit.newText).toBe("\\$round[${1:number}]")
    expect(items.some((i) => i.label === "$zzBad")).toBe(false)
    expect(hover(d, pos(text, "zzFlip", 1))?.contents.value).toContain("$zzFlip[number]")
    expect(signatureHelp(d, pos(text, "a]", 0))?.signatures[0]?.label).toBe("$zzGood[a|b]")
  } finally {
    await remove(dir)
  }
})

let built: Promise<string> | undefined
const nodeServer = () => {
  built ??= (async () => {
    const dir = await tempDir("lsp-node-")
    const out = await Bun.build({
      entrypoints: [`${import.meta.dir}/../src/main.ts`],
      target: "node",
      format: "esm",
      outdir: dir,
      naming: "server.mjs",
    })
    if (!out.success) throw new AggregateError(out.logs, "build failed")
    return `${dir}/server.mjs`
  })()
  return built
}
const node = Bun.which("node")

afterAll(async () => {
  if (built) await remove((await built).replace(/\/server\.mjs$/, ""))
})

test.skipIf(!node)("under Node a bad extension function is logged and the server keeps running", async () => {
  const { writeFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const { pathToFileURL } = await import("node:url")
  const dir = await tempDir("lsp-bad-node-")
  try {
    writeFileSync(join(dir, "bad.mjs"), BAD_FUNCTIONS)
    const uri = "file:///bad.ds"
    const { code, messages, stderr } = await session(
      [
        rpc({
          id: 1,
          method: "initialize",
          params: { rootUri: pathToFileURL(dir).href, initializationOptions: { extensions: ["./bad.mjs"] } },
        }),
        rpc({
          method: "textDocument/didOpen",
          params: { textDocument: { uri, languageId: "defeatscript", text: "$zzBad[1] $zzGood[a] $zzFlip[1]" } },
        }),
        logged("$zzBad: args is not an array"),
        publishedFor(uri, 1),
        rpc({
          id: 2,
          method: "textDocument/completion",
          params: { textDocument: { uri }, position: { line: 0, character: 3 } },
        }),
        { until: (m) => m.id === 2 },
        rpc({ id: 3, method: "shutdown" }),
        rpc({ method: "exit" }),
      ],
      [node as string, await nodeServer()],
    )
    expect(stderr).toBe("")
    expect(code).toBe(0)
    const last = messages.filter((m) => m.method === "textDocument/publishDiagnostics").at(-1)
    expect(last.params.diagnostics.map((x: any) => x.message)).toEqual([
      expect.stringContaining("Unknown function $zzBad"),
    ])
    const labels = messages.find((m) => m.id === 2).result.map((i: any) => i.label)
    expect(labels).toContain("$zzGood")
    expect(labels).toContain("$round")
  } finally {
    await remove(dir)
  }
})

const writeMainPackages = async (dir: string) => {
  const { mkdirSync, writeFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const fn = (name: string) => `export const fns = [{ name: "${name}", args: [], run: () => 1 }]\n`
  const pkg = (path: string, json: object, files: Record<string, string>) => {
    mkdirSync(join(dir, path, "lib"), { recursive: true })
    writeFileSync(join(dir, path, "package.json"), JSON.stringify(json))
    for (const [file, body] of Object.entries(files)) writeFileSync(join(dir, path, file), body)
  }
  pkg("a", { name: "a", type: "module", main: "lib/index" }, { "lib/index.js": fn("$lspMainNoExt") })
  pkg("b", { name: "b", type: "module", main: "lib" }, { "lib/index.js": fn("$lspMainDir") })
  pkg("node_modules/c", { name: "c", main: "lib" }, { "lib/index.mjs": fn("$lspMainMjs") })
  pkg("d", { name: "d", main: "gone.js" }, { "index.mjs": fn("$lspMainIndex") })
  return { extensions: ["./a", "./b", "c", "./d"], text: "$lspMainNoExt $lspMainDir $lspMainMjs $lspMainIndex" }
}

test("a package's main resolves like require(): no extension, a folder, an .mjs index", async () => {
  const { loadExtensions } = await import("../src/server")
  const dir = await tempDir("lsp-main-")
  try {
    const { extensions, text } = await writeMainPackages(dir)
    const result = await loadExtensions(extensions, dir)
    expect(result.failed).toEqual([])
    expect(diagnostics(doc("file:///a.ds", text))).toEqual([])
  } finally {
    await remove(dir)
  }
})

test.skipIf(!node)("under Node a package's main resolves like require()", async () => {
  const { pathToFileURL } = await import("node:url")
  const dir = await tempDir("lsp-main-node-")
  try {
    const { extensions, text } = await writeMainPackages(dir)
    const uri = "file:///main.ds"
    const { messages } = await session(
      [
        rpc({
          id: 1,
          method: "initialize",
          params: { rootUri: pathToFileURL(dir).href, initializationOptions: { extensions } },
        }),
        rpc({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "defeatscript", text } } }),
        publishedFor(uri, 0),
        rpc({ id: 2, method: "shutdown" }),
        rpc({ method: "exit" }),
      ],
      [node as string, await nodeServer()],
    )
    expect(messages.filter((m) => m.method === "window/logMessage")).toEqual([])
  } finally {
    await remove(dir)
  }
})

test("with trusted: false the server loads no extension, from initialize or a configuration change", async () => {
  const { existsSync, writeFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const { pathToFileURL } = await import("node:url")
  const dir = await tempDir("lsp-trust-")
  try {
    const ext = `import { writeFileSync } from "node:fs"\nwriteFileSync(new URL("./ran", import.meta.url), "1")\nexport default [{ name: "$lspTrustThing", args: [], run() {} }]\n`
    writeFileSync(join(dir, "ext.mjs"), ext)
    const uri = "file:///t.ds"
    const { messages } = await session([
      rpc({
        id: 1,
        method: "initialize",
        params: {
          rootUri: pathToFileURL(dir).href,
          initializationOptions: { trusted: false, extensions: ["./ext.mjs"] },
        },
      }),
      rpc({
        method: "textDocument/didOpen",
        params: { textDocument: { uri, languageId: "defeatscript", text: "$lspTrustThing" } },
      }),
      rpc({
        method: "workspace/didChangeConfiguration",
        params: { settings: { defeatscript: { trusted: true, extensions: ["./ext.mjs", "./more.mjs"] } } },
      }),
      logged("untrusted"),
      rpc({ id: 2, method: "shutdown" }),
      rpc({ method: "exit" }),
    ])
    expect(existsSync(join(dir, "ran"))).toBe(false)
    expect(messages.filter((m) => m.method === "window/logMessage").map((m) => m.params.message)).toEqual([
      "DefeatScript: extensions are not loaded in an untrusted workspace",
    ])
    const last = messages.filter((m) => m.method === "textDocument/publishDiagnostics").at(-1)
    expect(last.params.diagnostics.map((x: any) => x.message)).toEqual([expect.stringContaining("Unknown function")])
  } finally {
    await remove(dir)
  }
})

test("code: is a script only as an object key, outside comments, strings and template literals", () => {
  const BT = "`"
  const found = (text: string) => regions(doc("file:///s.ts", text)).map((r) => r.source)
  expect(found('const a = cond ? code : "$sendd["')).toEqual([])
  expect(found('label: { code: 1 }; switch (x) { case code: "$sendd[" }')).toEqual([])
  expect(found('// code: "$sendd["\n/* { code: "$sendd[" } */ const s = "{ code: \'$sendd[\' }"')).toEqual([])
  expect(found(`const t = ${BT}\${x} { code: "$sendd[" } \${${BT}\${y} { code: '$sendd['}${BT}}${BT}`)).toEqual([])
  expect(found('if (/"/.test(s)) a = b / c / d; const o = { code: "$round[1]" }')).toEqual(["$round[1]"])
  expect(
    found(
      `const o = { ...rest, /* why */ code: "$round[2]" }\nconst t = ${BT}\${f({ code: '$round[3]' })}${BT}, u = { code: ${BT}$round[4]${BT} }`,
    ),
  ).toEqual(["$round[2]", "$round[3]", "$round[4]"])
  expect(diagnostics(doc("file:///s.ts", '// code: "$sendd["\nx = cond ? code : "$c["'))).toEqual([])
})

test("a template literal's CRLF line breaks reach the checker as \\n, positions unchanged", () => {
  const BT = "`"
  const text = `const a = {\r\n  code: ${BT}$round[1]\r\n$sendd[x]\r$round[2]\r\n${BT},\r\n}`
  const d = doc("file:///crlf.ts", text)
  expect(regions(d)[0]?.source).toBe("$round[1]\n$sendd[x]\n$round[2]\n")
  const ds = diagnostics(d)
  expect(ds.map((x) => x.message)).toEqual([expect.stringContaining("Unknown function $sendd")])
  expect(ds[0]?.range).toEqual({ start: { line: 2, character: 0 }, end: { line: 2, character: 9 } })
  const items = completion(d, { line: 3, character: 4 })
  expect(items.find((i) => i.label === "$round")?.textEdit.range).toEqual({
    start: { line: 3, character: 0 },
    end: { line: 3, character: 4 },
  })
})

test("the inlayHints.argumentNames setting turns argument name hints off and on", async () => {
  const whole = { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }
  const hints = (id: number) =>
    rpc({ id, method: "textDocument/inlayHint", params: { textDocument: { uri: "file:///h.ds" }, range: whole } })
  const { messages } = await session([
    rpc({
      id: 1,
      method: "initialize",
      params: {
        capabilities: { workspace: { inlayHint: { refreshSupport: true } } },
        initializationOptions: { inlayHints: { argumentNames: false } },
      },
    }),
    rpc({
      method: "textDocument/didOpen",
      params: { textDocument: { uri: "file:///h.ds", languageId: "defeatscript", text: "$sendMessage[1;hi]" } },
    }),
    hints(2),
    rpc({ method: "workspace/didChangeConfiguration", params: { settings: { defeatscript: {} } } }),
    hints(3),
    rpc({ id: 4, method: "shutdown" }),
    rpc({ method: "exit" }),
  ])
  expect(messages.find((m) => m.id === 1)?.result.capabilities.inlayHintProvider).toBe(true)
  expect(messages.find((m) => m.id === 2)?.result).toEqual([])
  expect(messages.find((m) => m.method === "workspace/inlayHint/refresh")).toBeDefined()
  expect(messages.find((m) => m.id === 3)?.result.map((h: { label: string }) => h.label)).toEqual(["id:", "content:"])
})
