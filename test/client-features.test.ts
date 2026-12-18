import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decode, encode, OP, RichPresence, socketPaths } from "../vscode/src/discord"
import { byModule, functionMarkdown, parseFunctions, signature } from "../vscode/src/docs"
import { FEATURES, features } from "../vscode/src/features"
import { codeRanges, isComment, rangeAt, scriptRanges, toggleComment } from "../vscode/src/scan"

test("feature toggles are sent only when one is off its default, then all of them", () => {
  expect(features(() => undefined)).toBeUndefined()
  expect(features((k) => (k === "features.hover" ? true : "yes"))).toBeUndefined()
  const off = features((k) => (k === "features.hover" ? false : undefined))
  expect(off).toEqual({ ...FEATURES, hover: false })
  expect(features((k) => k === "features.workspaceDiagnostics" || undefined)?.workspaceDiagnostics).toBe(true)
  expect(features((k) => (k === "features.formatting" ? false : undefined))?.formatting).toBe(false)
})

const code = (text: string) => codeRanges(text).map((r) => text.slice(r.start, r.end))

test("code: strings are found like the server finds them, approximately", () => {
  expect(code(`x({ name: "a", code: "$ping" })`)).toEqual(["$ping"])
  expect(code(`x({ "code": '$a', 'code': \`$b\` })`)).toEqual(["$a", "$b"])
  expect(code(`a ? code : "$x"`)).toEqual([])
  expect(code(`// { code: "$x" }\n/* , code: "$y" */ "{ code: '$z' }"`)).toEqual([])
  expect(code("({ code: `$a ${b}` })")).toEqual([])
  expect(code(`({ code: "$a[\\"]" })`)).toEqual([`$a[\\"]`])
  expect(code(`({ code: "$a\n})`)).toEqual(["$a"])
  const text = `({ code: "$a" })`
  const [r] = codeRanges(text)
  expect(rangeAt(codeRanges(text), text.indexOf("$a"))).toEqual(r)
  expect(rangeAt(codeRanges(text), 0)).toBeUndefined()
})

test("only DefeatScript files get code ranges in the client: an import or a commands folder", () => {
  const body = 'export default { type: "validation", code: "E1" }'
  const root = join(tmpdir(), "ws")
  expect(scriptRanges(body, join(root, "src", "a.ts"), [root], undefined)).toEqual([])
  expect(scriptRanges(`import "@bydefeat/defeatscript"\n${body}`, undefined, [], undefined)).toHaveLength(1)
  expect(scriptRanges(body, join(root, "commands", "a.ts"), [root], undefined)).toHaveLength(1)
  expect(scriptRanges(body, join(root, "bot", "a.ts"), [root], ["bot", 1])).toHaveLength(1)
  expect(scriptRanges(body, join(root, "commands", "a.ts"), [root], [])).toEqual([])
})

const apply = (text: string, edits: { start: number; end: number; text: string }[]) =>
  [...edits].sort((a, b) => b.start - a.start).reduce((s, e) => s.slice(0, e.start) + e.text + s.slice(e.end), text)

test("the comment toggle wraps and unwraps code in $c[ ]", () => {
  const text = "({ code: `\n  $ping\n  $send[hi]\n` })"
  const ranges = codeRanges(text)
  const at = text.indexOf("$ping") + 2
  const once = apply(text, toggleComment(text, ranges, [{ start: at, end: at }]))
  expect(once).toBe("({ code: `\n  $c[ $ping ]\n  $send[hi]\n` })")
  const back = toggleComment(once, codeRanges(once), [{ start: at, end: at }])
  expect(apply(once, back)).toBe(text)
  const all = toggleComment(text, ranges, [{ start: text.indexOf("$ping"), end: text.indexOf("]") }])
  expect(apply(text, all)).toBe("({ code: `\n  $c[ $ping ]\n  $c[ $send[hi] ]\n` })")
  const sel = { start: text.indexOf("hi"), end: text.indexOf("hi") + 2 }
  expect(apply(text, toggleComment(text, ranges, [sel]))).toContain("$send[$c[ hi ]]")
  expect(toggleComment(text, ranges, [{ start: 0, end: 0 }])).toEqual([])
  expect(toggleComment(text, ranges, [sel, { start: sel.start + 1, end: sel.start + 1 }])).toHaveLength(1)
})

test("isComment: one $c[ ] whose ] is last", () => {
  expect(isComment("$c[ a ]")).toBe(true)
  expect(isComment("$c[a[b]]")).toBe(true)
  expect(isComment("$c[a] $b[c]")).toBe(false)
  expect(isComment("$c[a\\]")).toBe(false)
})

test("function metadata: parsed defensively, documented like the server's hover", () => {
  expect(parseFunctions({})).toBeUndefined()
  const fns = parseFunctions([
    {
      name: "$send",
      module: "discord",
      tier: "unsafe",
      description: "Sends a message",
      args: [
        { kind: "string" },
        { kind: "enum", values: ["a", "b"], optional: true },
        { kind: "string", rest: true, optional: true },
      ],
    },
    { name: "$ping", module: "stdlib" },
    { module: "bad" },
    "bad",
  ]) as NonNullable<ReturnType<typeof parseFunctions>>
  expect(fns.map((f) => f.name)).toEqual(["$send", "$ping"])
  expect(signature(fns[0] as (typeof fns)[number])).toBe("$send[string;a|b?;...string?]")
  expect(signature(fns[1] as (typeof fns)[number])).toBe("$ping")
  const md = functionMarkdown(fns[0] as (typeof fns)[number])
  expect(md).toContain("```defeatscript\n$send[string;a|b?;...string?]\n```")
  expect(md).toContain("Tier: unsafe · Module: discord")
  expect(md).toContain("2. `enum` (optional): `a`, `b`")
  expect(byModule(fns).map(([m]) => m)).toEqual(["discord", "stdlib"])
})

test("Discord IPC frames", () => {
  const frame = encode(OP.frame, { cmd: "SET_ACTIVITY" })
  expect(frame.readInt32LE(0)).toBe(1)
  expect(frame.readInt32LE(4)).toBe(frame.length - 8)
  const both = Buffer.concat([encode(OP.handshake, { v: 1 }), frame])
  const { frames, rest } = decode(both.subarray(0, both.length - 2))
  expect(frames).toEqual([{ op: 0, data: { v: 1 } }])
  expect(decode(Buffer.concat([rest, both.subarray(both.length - 2)])).frames[0]?.data).toEqual({
    cmd: "SET_ACTIVITY",
  })
  const bad = Buffer.alloc(8)
  bad.writeInt32LE(OP.frame, 0)
  for (const length of [-8, 2 ** 30]) {
    bad.writeInt32LE(length, 4)
    expect(() => decode(bad)).toThrow()
  }
  expect(socketPaths("win32", {})[0]).toBe("\\\\?\\pipe\\discord-ipc-0")
  expect(socketPaths("linux", { XDG_RUNTIME_DIR: "/run/user/1" })).toContain("/run/user/1/discord-ipc-3")
})

test.skipIf(process.platform === "win32")(
  "Rich Presence: handshake, then the activity, errors only logged",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "ds-rpc-"))
    const path = join(dir, "discord-ipc-0")
    const received: { op: number; data: any }[] = []
    const server = createServer((socket) => {
      let buf: Buffer = Buffer.alloc(0)
      socket.on("data", (chunk: Buffer) => {
        const { frames, rest } = decode(Buffer.concat([buf, chunk]))
        buf = rest
        for (const f of frames) {
          received.push(f)
          if (f.op === OP.handshake) socket.write(encode(OP.frame, { cmd: "DISPATCH", evt: "READY" }))
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(path, resolve))
    const logs: string[] = []
    try {
      const rpc = new RichPresence("123456789012345678", (m) => logs.push(m), [join(dir, "missing"), path])
      await rpc.setActivity({ details: "Editing a DefeatScript file" })
      await rpc.setActivity(null)
      await new Promise((r) => setTimeout(r, 50))
      expect(received[0]).toEqual({ op: 0, data: { v: 1, client_id: "123456789012345678" } })
      expect(received[1]?.data.args.activity).toEqual({ details: "Editing a DefeatScript file" })
      expect(received[1]?.data.cmd).toBe("SET_ACTIVITY")
      expect(received[2]?.data.args.activity).toBeUndefined()
      rpc.dispose()
      const none = new RichPresence("1", (m) => logs.push(m), [join(dir, "missing")])
      await none.setActivity({ details: "x" })
      expect(logs.at(-1)).toContain("Discord is not running")
    } finally {
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
