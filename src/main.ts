import { readFile, stat } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  codeActions,
  colorPresentations,
  completion,
  type Doc,
  definition,
  diagnostics,
  doc,
  documentColors,
  documentSymbols,
  foldingRanges,
  functionList,
  hover,
  loadExtensions,
  prepareRename,
  regions,
  rename,
  resetFunctions,
  semanticTokens,
  signatureHelp,
  tokenModifiers,
  tokenTypes,
} from "./server"
import { SOURCE_GLOB, scanned, workspaceFiles } from "./workspace"

interface Message {
  id?: number | string
  method?: string
  params?: any
}

/** The features a client can turn off; workspaceDiagnostics is off unless turned on. */
const DEFAULT_FEATURES = {
  diagnostics: true,
  completion: true,
  hover: true,
  signatureHelp: true,
  folding: true,
  semanticTokens: true,
  colors: true,
  quickFixes: true,
  variables: true,
  workspaceDiagnostics: false,
}
type Features = typeof DEFAULT_FEATURES

/** The commands the server runs (workspace/executeCommand). Client-only ones are not listed. */
const RELOAD = "defeatscript.reloadExtensions"

const docs = new Map<string, Doc>()
let allowUnsafe = false
let features: Features = { ...DEFAULT_FEATURES }
// false (the VSCode extension's value in an untrusted workspace): no extension is ever loaded, as loading
// one runs its code. Only initialize sets it; a configuration change cannot turn it back on
let trusted = true
let shutdown = false
let root = process.cwd()
let folders: string[] = []
const requested = new Set<string>()
// the extensions the settings list now: what a reload loads
let listed: string[] = []
let canWatch = false
let watching = false
let defaultRename = false
let initialized = false

const send = (msg: object) => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg })
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

/** Writes to the client's output panel: 1 error, 2 warning, 3 info. */
const log = (type: 1 | 2 | 3, message: string) => send({ method: "window/logMessage", params: { type, message } })

/** The problems of a document, as the features turned on ask. */
const check = (d: Doc) => (features.diagnostics ? diagnostics(d, allowUnsafe, { variables: features.variables }) : [])

const publish = (uri: string) => {
  const d = docs.get(uri)
  let list: unknown[] = []
  try {
    list = d ? check(d) : []
  } catch (e) {
    log(1, `DefeatScript: could not check ${uri}: ${e}`)
  }
  send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: list } })
}

// -------------------------------------------------------------------------------------------------------
// workspace diagnostics: files that are not open, read from disk

/** The files not open whose diagnostics were published from disk. */
const fromDisk = new Set<string>()
let scans = 0

const isOpen = (path: string) =>
  [...docs.keys()].some((u) => {
    try {
      return u.startsWith("file:") && fileURLToPath(u) === path
    } catch {
      return false
    }
  })

/** Checks a file's text from disk and publishes; a file without DefeatScript publishes only to clear. */
const checkFile = (path: string, text: string) => {
  const uri = pathToFileURL(path).href
  const d = doc(uri, text)
  let list: unknown[] = []
  try {
    if ((!d.script || text.includes("code")) && regions(d).length) list = check(d)
  } catch (e) {
    log(1, `DefeatScript: could not check ${path}: ${e}`)
  }
  if (!list.length && !fromDisk.has(uri)) return
  if (list.length) fromDisk.add(uri)
  else fromDisk.delete(uri)
  send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: list } })
}

const clearDisk = () => {
  for (const uri of fromDisk) send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [] } })
  fromDisk.clear()
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

/**
 * Checks every source file of the workspace folders that is not open, one at a time and yielding between
 * them, so requests are answered during a scan. A newer scan (a setting changed) stops an older one.
 */
async function scanWorkspace() {
  const scan = ++scans
  if (!features.workspaceDiagnostics) return clearDisk()
  watch()
  for await (const f of workspaceFiles(folders)) {
    if (scan !== scans || !features.workspaceDiagnostics) return
    if (!isOpen(f.path)) checkFile(f.path, f.text)
    await tick()
  }
}

/** Checks one file of the workspace again (it changed on disk, or was closed). */
async function recheck(path: string) {
  const folder = folders.find((f) => path.startsWith(f))
  if (!features.workspaceDiagnostics || !folder || isOpen(path) || !scanned(path, folder)) return
  const size = (await stat(path).catch(() => undefined))?.size
  const text =
    size !== undefined && size <= 1024 * 1024 ? await readFile(path, "utf8").catch(() => undefined) : undefined
  if (text === undefined) return forget(pathToFileURL(path).href)
  checkFile(path, text)
}

const forget = (uri: string) => {
  if (!fromDisk.delete(uri)) return
  send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [] } })
}

/** Asks the client to send workspace/didChangeWatchedFiles for source files, when it can be asked. */
const watch = () => {
  if (watching || !canWatch || !initialized) return
  watching = true
  send({
    id: "defeatscript/watch",
    method: "client/registerCapability",
    params: {
      registrations: [
        {
          id: "defeatscript-watched-files",
          method: "workspace/didChangeWatchedFiles",
          registerOptions: { watchers: [{ globPattern: SOURCE_GLOB }] },
        },
      ],
    },
  })
}

/** Publishes every open document again, and the workspace when it is checked. */
const republish = () => {
  for (const uri of docs.keys()) publish(uri)
  if (features.workspaceDiagnostics) void scanWorkspace()
}

// -------------------------------------------------------------------------------------------------------
// settings and extensions

/** Features from a settings object: a missing or invalid `features` means every default. */
const featuresOf = (value: unknown): Features => {
  const next = { ...DEFAULT_FEATURES }
  if (typeof value === "object" && value !== null)
    for (const key of Object.keys(next) as (keyof Features)[]) {
      const v = (value as Record<string, unknown>)[key]
      if (typeof v === "boolean") next[key] = v
    }
  return next
}

let refused = false

/**
 * Loads the extensions not loaded yet and republishes. A module stays loaded once imported: removing an
 * entry from the list takes a reload (defeatscript.reloadExtensions) or a server restart.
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
  listed = extensions.filter((x: unknown): x is string => typeof x === "string")
  const fresh = listed.filter((x) => !requested.has(x))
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
      if (loaded.length) republish()
    })
    // nothing above should throw; if it does, it is logged rather than an unhandled rejection ending the process
    .catch((e: unknown) => {
      for (const x of fresh) requested.delete(x)
      log(1, `DefeatScript: loading extensions failed: ${e}`)
    })
}

/**
 * Forgets every extension function and imports the listed extensions again, their files read anew (the
 * module cache is bypassed for each extension's entry file), then republishes.
 */
async function reloadExtensions() {
  if (!trusted) {
    log(2, "DefeatScript: extensions are not loaded in an untrusted workspace")
    return { loaded: [], failed: [] }
  }
  resetFunctions()
  requested.clear()
  for (const x of listed) requested.add(x)
  const result = await loadExtensions(listed, root, { fresh: true })
  for (const f of result.failed) {
    if (!result.loaded.includes(f.specifier)) requested.delete(f.specifier)
    log(2, `DefeatScript: could not load extension ${f.specifier}: ${f.error}`)
  }
  log(3, `DefeatScript: reloaded ${result.loaded.length} extension(s)`)
  republish()
  return result
}

const pathOf = (uri: unknown): string | undefined => {
  if (typeof uri !== "string" || !uri.startsWith("file:")) return undefined
  try {
    return fileURLToPath(uri)
  } catch {
    return undefined
  }
}

// -------------------------------------------------------------------------------------------------------
// messages

const at = (p: any, fn: (d: Doc, pos: any) => unknown) => {
  const d = docs.get(p.textDocument.uri)
  return d ? fn(d, p.position) : null
}

const withDoc = (p: any, fn: (d: Doc) => unknown) => {
  const d = docs.get(p?.textDocument?.uri)
  return d ? fn(d) : null
}

const requests: Record<string, (p: any) => unknown> = {
  initialize: (p) => {
    const options = p?.initializationOptions
    allowUnsafe = options?.allowUnsafe === true
    trusted = options?.trusted !== false
    features = featuresOf(options?.features)
    const uri: string | undefined = p?.workspaceFolders?.[0]?.uri ?? p?.rootUri ?? undefined
    root = uri?.startsWith("file:") ? fileURLToPath(uri) : (p?.rootPath ?? process.cwd())
    const all: unknown[] = Array.isArray(p?.workspaceFolders) ? p.workspaceFolders.map((f: any) => f?.uri) : [uri]
    folders = all.map(pathOf).filter((x): x is string => x !== undefined)
    if (!folders.length && typeof p?.rootPath === "string") folders = [p.rootPath]
    canWatch = p?.capabilities?.workspace?.didChangeWatchedFiles?.dynamicRegistration === true
    defaultRename = p?.capabilities?.textDocument?.rename?.prepareSupportDefaultBehavior === 1
    useExtensions(options?.extensions)
    return {
      capabilities: {
        textDocumentSync: 1,
        completionProvider: { triggerCharacters: ["$", "[", ";", '"', "'"] },
        hoverProvider: true,
        signatureHelpProvider: { triggerCharacters: ["[", ";"] },
        definitionProvider: true,
        codeActionProvider: { codeActionKinds: ["quickfix"] },
        foldingRangeProvider: true,
        semanticTokensProvider: { legend: { tokenTypes, tokenModifiers }, full: true, range: true },
        colorProvider: true,
        documentSymbolProvider: true,
        renameProvider: { prepareProvider: true },
        executeCommandProvider: { commands: [RELOAD] },
        workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
      },
      serverInfo: { name: "defeatscript-lsp" },
    }
  },
  shutdown: () => {
    shutdown = true
    return null
  },
  "textDocument/completion": (p) => (features.completion ? at(p, completion) : null),
  "textDocument/hover": (p) => (features.hover ? at(p, hover) : null),
  "textDocument/signatureHelp": (p) => (features.signatureHelp ? at(p, signatureHelp) : null),
  "textDocument/definition": (p) => at(p, definition),
  "textDocument/codeAction": (p) =>
    features.quickFixes ? withDoc(p, (d) => codeActions(d, p?.context?.diagnostics ?? [], p?.context?.only)) : [],
  "textDocument/foldingRange": (p) => (features.folding ? withDoc(p, foldingRanges) : []),
  // only for .ds files: an editor shows one provider's tokens per document, and in TS/JS that is the
  // TypeScript extension's (code: strings keep the injection grammar's colours)
  "textDocument/semanticTokens/full": (p) =>
    features.semanticTokens ? withDoc(p, (d) => (d.script ? null : semanticTokens(d))) : null,
  "textDocument/semanticTokens/range": (p) =>
    features.semanticTokens ? withDoc(p, (d) => (d.script ? null : semanticTokens(d, p.range))) : null,
  "textDocument/documentColor": (p) => (features.colors ? withDoc(p, documentColors) : []),
  "textDocument/colorPresentation": (p) =>
    features.colors ? withDoc(p, (d) => colorPresentations(d, p.color, p.range)) : [],
  "textDocument/documentSymbol": (p) => withDoc(p, documentSymbols),
  // null makes VSCode's client refuse the rename; the default behaviour lets the next provider (TypeScript's) try
  "textDocument/prepareRename": (p) => at(p, prepareRename) ?? (defaultRename ? { defaultBehavior: true } : null),
  "textDocument/rename": (p) => withDoc(p, (d) => rename(d, p.position, p.newName)),
  "workspace/executeCommand": (p) => {
    if (p?.command === RELOAD) return reloadExtensions()
    throw new Error(`Unknown command ${p?.command}`)
  },
  "defeatscript/functions": () => functionList(),
}

const notifications: Record<string, (p: any) => void> = {
  initialized: () => {
    initialized = true
    if (features.workspaceDiagnostics) void scanWorkspace()
  },
  exit: () => process.exit(shutdown ? 0 : 1),
  // VSCode sends the "defeatscript" section when it changes (synchronize.configurationSection)
  "workspace/didChangeConfiguration": (p) => {
    const settings = p?.settings?.defeatscript
    if (!settings || typeof settings !== "object") return
    const before = { allowUnsafe, features }
    if (typeof settings.allowUnsafe === "boolean") allowUnsafe = settings.allowUnsafe
    // no features: every default again
    features = featuresOf(settings.features)
    const changed = (k: keyof Features) => before.features[k] !== features[k]
    if (before.allowUnsafe !== allowUnsafe || changed("diagnostics") || changed("variables")) {
      for (const uri of docs.keys()) publish(uri)
      if (features.workspaceDiagnostics && !changed("workspaceDiagnostics")) void scanWorkspace()
    }
    if (changed("workspaceDiagnostics")) void scanWorkspace()
    useExtensions(settings.extensions)
  },
  "workspace/didChangeWorkspaceFolders": (p) => {
    const removed = new Set((p?.event?.removed ?? []).map((f: any) => pathOf(f?.uri)))
    const added = (p?.event?.added ?? []).map((f: any) => pathOf(f?.uri)).filter(Boolean) as string[]
    folders = [...folders.filter((f) => !removed.has(f)), ...added]
    if (features.workspaceDiagnostics) {
      clearDisk()
      void scanWorkspace()
    }
  },
  "workspace/didChangeWatchedFiles": (p) => {
    for (const change of p?.changes ?? []) {
      const path = pathOf(change?.uri)
      if (!path) continue
      // 3: deleted
      if (change.type === 3) forget(change.uri)
      else void recheck(path)
    }
  },
  "textDocument/didOpen": ({ textDocument: t }) => {
    docs.set(t.uri, doc(t.uri, t.text, t.languageId))
    fromDisk.delete(t.uri)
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
    // checked from disk again, as the workspace's other files are
    const path = pathOf(t.uri)
    if (path && features.workspaceDiagnostics) void recheck(path)
  },
}

const reply = (id: number | string, result: unknown) => send({ id, result: result ?? null })
const fail = (id: number | string, e: unknown) => send({ id, error: { code: -32603, message: String(e) } })

const handle = (msg: Message) => {
  const method = msg.method
  if (!method) return
  const id = msg.id
  try {
    const own = <T>(table: Record<string, T>) => (Object.hasOwn(table, method) ? table[method] : undefined)
    if (id === undefined) return own(notifications)?.(msg.params)
    const fn = own(requests)
    if (!fn) return send({ id, error: { code: -32601, message: `Unhandled method ${msg.method}` } })
    const result = fn(msg.params)
    if (result instanceof Promise)
      result.then(
        (r) => reply(id, r),
        (e) => fail(id, e),
      )
    else reply(id, result)
  } catch (e) {
    if (id === undefined) process.stderr.write(`${e}\n`)
    else fail(id, e)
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
