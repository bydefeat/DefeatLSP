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
