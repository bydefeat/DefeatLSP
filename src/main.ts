import { completion, type Doc, definition, diagnostics, doc, hover, signatureHelp } from "./server"

interface Message {
  id?: number | string
  method?: string
  params?: any
}

const docs = new Map<string, Doc>()
let allowUnsafe = false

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
  shutdown: () => null,
  "textDocument/completion": (p) => at(p, completion),
  "textDocument/hover": (p) => at(p, hover),
  "textDocument/signatureHelp": (p) => at(p, signatureHelp),
  "textDocument/definition": (p) => at(p, definition),
}

const notifications: Record<string, (p: any) => void> = {
  exit: () => process.exit(0),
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
  try {
    if (msg.id === undefined) return notifications[msg.method ?? ""]?.(msg.params)
    const fn = requests[msg.method ?? ""]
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
    handle(JSON.parse(body))
  }
})
