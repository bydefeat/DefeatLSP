import { fileURLToPath } from "node:url"
import { completion, type Doc, definition, diagnostics, doc, hover, loadExtensions, signatureHelp } from "./server"

interface Message {
  id?: number | string
  method?: string
  params?: any
}

const docs = new Map<string, Doc>()
let allowUnsafe = false
// false (the VSCode extension's value in an untrusted workspace): no extension is ever loaded, as loading
// one runs its code. Only initialize sets it; a configuration change cannot turn it back on
let trusted = true
let shutdown = false
let root = process.cwd()
const requested = new Set<string>()

const send = (msg: object) => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg })
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

/** Writes to the client's output panel: 1 error, 2 warning, 3 info. */
const log = (type: 1 | 2 | 3, message: string) => send({ method: "window/logMessage", params: { type, message } })

const publish = (uri: string) => {
  const d = docs.get(uri)
  let list: unknown[] = []
  try {
    list = d ? diagnostics(d, allowUnsafe) : []
  } catch (e) {
    log(1, `DefeatScript: could not check ${uri}: ${e}`)
  }
  send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: list } })
}

let refused = false

/**
 * Loads the extensions not loaded yet and republishes. A module stays loaded once imported: removing an
 * entry from the list takes a server restart.
 */
const useExtensions = (extensions: unknown) => {
  if (!Array.isArray(extensions)) return
  if (!trusted) {
    if (extensions.length && !refused) {
      refused = true
      log(2, "DefeatScript: extensions are not loaded in an untrusted workspace")
    }
    return
  }
  const fresh = extensions.filter((x: unknown): x is string => typeof x === "string" && !requested.has(x))
  if (!fresh.length) return
  for (const x of fresh) requested.add(x)
  loadExtensions(fresh, root)
    .then(({ loaded, failed }) => {
      for (const f of failed) {
        // a module that could not be loaded is tried again when the setting changes (after a fix or an install)
        if (!loaded.includes(f.specifier)) requested.delete(f.specifier)
        log(2, `DefeatScript: could not load extension ${f.specifier}: ${f.error}`)
      }
      // publish does not throw: one document that cannot be checked does not stop the others
      if (loaded.length) for (const uri of docs.keys()) publish(uri)
    })
    // nothing above should throw; if it does, it is logged rather than an unhandled rejection ending the process
    .catch((e: unknown) => {
      for (const x of fresh) requested.delete(x)
      log(1, `DefeatScript: loading extensions failed: ${e}`)
    })
}

const at = (p: any, fn: (d: Doc, pos: any) => unknown) => {
  const d = docs.get(p.textDocument.uri)
  return d ? fn(d, p.position) : null
}

const requests: Record<string, (p: any) => unknown> = {
  initialize: (p) => {
    allowUnsafe = p?.initializationOptions?.allowUnsafe === true
    trusted = p?.initializationOptions?.trusted !== false
    const uri: string | undefined = p?.workspaceFolders?.[0]?.uri ?? p?.rootUri ?? undefined
    root = uri?.startsWith("file:") ? fileURLToPath(uri) : (p?.rootPath ?? process.cwd())
    useExtensions(p?.initializationOptions?.extensions)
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
  // VSCode sends the "defeatscript" section when it changes (synchronize.configurationSection)
  "workspace/didChangeConfiguration": (p) => {
    const settings = p?.settings?.defeatscript
    if (!settings || typeof settings !== "object") return
    if (typeof settings.allowUnsafe === "boolean" && settings.allowUnsafe !== allowUnsafe) {
      allowUnsafe = settings.allowUnsafe
      for (const uri of docs.keys()) publish(uri)
    }
    useExtensions(settings.extensions)
  },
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
