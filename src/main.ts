import { fileURLToPath } from "node:url"
import { completion, type Doc, definition, diagnostics, doc, hover, loadExtensions, signatureHelp } from "./server"

interface Message {
  id?: number | string
  method?: string
  params?: any
}

const docs = new Map<string, Doc>()
let allowUnsafe = false
let shutdown = false

const send = (msg: object) => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg })
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

const publish = (uri: string) => {
  const d = docs.get(uri)
  send({
    method: "textDocument/publishDiagnostics",
    params: { uri, diagnostics: d ? diagnostics(d, allowUnsafe) : [] },
  })
}

const at = (p: any, fn: (d: Doc, pos: any) => unknown) => {
  const d = docs.get(p.textDocument.uri)
  return d ? fn(d, p.position) : null
}

const requests: Record<string, (p: any) => unknown> = {
  initialize: (p) => {
    allowUnsafe = p?.initializationOptions?.allowUnsafe === true
    const extensions = p?.initializationOptions?.extensions
    if (Array.isArray(extensions) && extensions.length) {
      const uri: string | undefined = p?.workspaceFolders?.[0]?.uri ?? p?.rootUri ?? undefined
      const root = uri?.startsWith("file:") ? fileURLToPath(uri) : (p?.rootPath ?? process.cwd())
      void loadExtensions(
        extensions.filter((x: unknown): x is string => typeof x === "string"),
        root,
      ).then(({ loaded, failed }) => {
        for (const f of failed)
          send({
            method: "window/logMessage",
            params: { type: 2, message: `DefeatScript: could not load extension ${f.specifier}: ${f.error}` },
          })
        if (loaded.length) for (const uri of docs.keys()) publish(uri)
      })
    }
    return {
      capabilities: {
        textDocumentSync: 1,
        completionProvider: { triggerCharacters: ["$", "[", ";"] },
        hoverProvider: true,
        signatureHelpProvider: { triggerCharacters: ["[", ";"] },
        definitionProvider: true,
      },
      serverInfo: { name: "defeatscript-lsp" },
    }
  },
  shutdown: () => {
    shutdown = true
    return null
  },
  "textDocument/completion": (p) => at(p, completion),
  "textDocument/hover": (p) => at(p, hover),
  "textDocument/signatureHelp": (p) => at(p, signatureHelp),
  "textDocument/definition": (p) => at(p, definition),
}

const notifications: Record<string, (p: any) => void> = {
  exit: () => process.exit(shutdown ? 0 : 1),
  "textDocument/didOpen": ({ textDocument: t }) => {
    docs.set(t.uri, doc(t.uri, t.text, t.languageId))
    publish(t.uri)
  },
  "textDocument/didChange": ({ textDocument: t, contentChanges }) => {
    const d = docs.get(t.uri)
    if (!d) return
    d.text = contentChanges[contentChanges.length - 1].text
    publish(t.uri)
  },
  "textDocument/didClose": ({ textDocument: t }) => {
    docs.delete(t.uri)
    publish(t.uri)
  },
}

const handle = (msg: Message) => {
  const method = msg.method
  if (!method) return
  try {
    const own = <T>(table: Record<string, T>) => (Object.hasOwn(table, method) ? table[method] : undefined)
    if (msg.id === undefined) return own(notifications)?.(msg.params)
    const fn = own(requests)
    if (!fn) return send({ id: msg.id, error: { code: -32601, message: `Unhandled method ${msg.method}` } })
    send({ id: msg.id, result: fn(msg.params) ?? null })
  } catch (e) {
    if (msg.id === undefined) process.stderr.write(`${e}\n`)
    else send({ id: msg.id, error: { code: -32603, message: String(e) } })
  }
}

let buf = Buffer.alloc(0)
process.stdin.on("data", (chunk: Buffer) => {
  buf = Buffer.concat([buf, chunk])
  for (;;) {
    const head = buf.indexOf("\r\n\r\n")
    if (head < 0) return
    const length = Number(/content-length: *(\d+)/i.exec(buf.subarray(0, head).toString())?.[1] ?? 0)
    if (buf.length < head + 4 + length) return
    const body = buf.subarray(head + 4, head + 4 + length).toString()
    buf = buf.subarray(head + 4 + length)
    let msg: unknown
    try {
      msg = JSON.parse(body)
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } })
      continue
    }
    if (msg && typeof msg === "object") handle(msg as Message)
  }
})
