import { expect, test } from "bun:test"
import {
  completion,
  definition,
  diagnostics,
  doc,
  hover,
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

test("offsetAt clamps a character past the line end to that line", () => {
  expect(offsetAt("ab\r\ncd", { line: 0, character: 99 })).toBe(2)
  expect(offsetAt("ab\ncd", { line: 0, character: 99 })).toBe(2)
  expect(offsetAt("ab\ncd", { line: 1, character: 99 })).toBe(5)
})

const frame = (body: string) => `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`

const session = async (input: (string | Uint8Array)[]) => {
  const proc = Bun.spawn(["bun", `${import.meta.dir}/../src/main.ts`], { stdin: "pipe", stdout: "pipe" })
  for (const part of input) {
    proc.stdin.write(part)
    await proc.stdin.flush()
    await Bun.sleep(20)
  }
  proc.stdin.end()
  const out = await new Response(proc.stdout).text()
  const messages = out
    .split(/Content-Length: \d+\r\n\r\n/)
    .filter(Boolean)
    .map((m) => JSON.parse(m))
  return { code: await proc.exited, messages }
}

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
    // the same function as a module and again in an array, as packages that export both do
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
    const rpc = (msg: object) => frame(JSON.stringify({ jsonrpc: "2.0", ...msg }))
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
      new Uint8Array(),
      new Uint8Array(),
      new Uint8Array(),
      new Uint8Array(),
      new Uint8Array(),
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
    const rpc = (msg: object) => frame(JSON.stringify({ jsonrpc: "2.0", ...msg }))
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
      new Uint8Array(),
      new Uint8Array(),
      new Uint8Array(),
      new Uint8Array(),
      new Uint8Array(),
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
