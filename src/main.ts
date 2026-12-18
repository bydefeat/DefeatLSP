import { basename } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  codeActions,
  colorPresentations,
  commandSymbols,
  completion,
  type Doc,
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
  inlayHints,
  type Location,
  loadExtensions,
  localUses,
  matchesQuery,
  type NameTarget,
  type NameUse,
  nameTargetAt,
  nameUses,
  prepareRename,
  regions,
  rename,
  resetFunctions,
  semanticTokens,
  signatureHelp,
  tokenModifiers,
  tokenTypes,
  validName,
} from "./server"
import {
  cachedFiles,
  commandFile,
  commandFoldersOf,
  defeatFile,
  forgetImports,
  inside,
  MAX_BYTES,
  readSource,
  SOURCE_GLOB,
  scanned,
  workspaceFiles,
} from "./workspace"

interface Message {
  id?: number | string
  method?: string
  params?: any
}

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
  formatting: true,
}
type Features = typeof DEFAULT_FEATURES

const RELOAD = "defeatscript.reloadExtensions"

const docs = new Map<string, Doc>()
let allowUnsafe = false
let features: Features = { ...DEFAULT_FEATURES }
let trusted = true
let shutdown = false
let root = process.cwd()
let folders: string[] = []
let commandFolders = commandFoldersOf(undefined)
const requested = new Set<string>()
let listed: string[] = []
let canWatch = false
let defaultRename = false
let argumentNames = true
let canRefreshHints = false

const send = (msg: object) => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg })
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

const log = (type: 1 | 2 | 3, message: string) => send({ method: "window/logMessage", params: { type, message } })

const check = (d: Doc) => (features.diagnostics ? diagnostics(d, allowUnsafe, { variables: features.variables }) : [])

const active = (d: Doc) => !d.script || defeatFile(pathOf(d.uri), d.text, folders, commandFolders)

const live = (uri: unknown) => {
  const d = typeof uri === "string" ? docs.get(uri) : undefined
  return d && (d.text.length > MAX_BYTES || !active(d)) ? { ...d, text: "" } : d
}

const publish = (uri: string) => {
  const d = live(uri)
  let list: unknown[] = []
  try {
    list = d ? check(d) : []
  } catch (e) {
    log(1, `DefeatScript: could not check ${uri}: ${e}`)
  }
  send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: list } })
}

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

const checkFile = (path: string, text: string) => {
  const uri = pathToFileURL(path).href
  const d = doc(uri, text)
  let list: unknown[] = []
  try {
    if ((!d.script || text.includes("code")) && active(d) && regions(d).length) list = check(d)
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

async function scanWorkspace() {
  const scan = ++scans
  if (!features.workspaceDiagnostics) return clearDisk()
  const onLimit = () => log(2, "DefeatScript: workspace diagnostics stopped at 2000 files; the rest are not checked")
  for await (const f of workspaceFiles(folders, { onLimit })) {
    if (scan !== scans || !features.workspaceDiagnostics) return
    if (!isOpen(f.path)) checkFile(f.path, f.text)
    await tick()
  }
}

function recheck(path: string) {
  const folder = folders.find((f) => inside(f, path))
  if (!features.workspaceDiagnostics || !folder || isOpen(path) || !scanned(path, folder)) return
  const text = readSource(path)
  if (text === undefined) return forget(pathToFileURL(path).href)
  checkFile(path, text)
}

const forget = (uri: string) => {
  if (!fromDisk.delete(uri)) return
  send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [] } })
}

const republish = () => {
  for (const uri of docs.keys()) publish(uri)
  if (features.workspaceDiagnostics) void scanWorkspace()
}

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

const roots = () => (folders.length ? folders : [root])

const useCommandFolders = (value: unknown) => {
  const next = commandFoldersOf(value)
  const changed = next.join("\0") !== commandFolders.join("\0")
  commandFolders = next
  if (changed) fileSymbols.clear()
  return changed
}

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
  loadExtensions(fresh, roots())
    .then(({ loaded, failed }) => {
      for (const f of failed) {
        if (!loaded.includes(f.specifier)) requested.delete(f.specifier)
        log(2, `DefeatScript: could not load extension ${f.specifier}: ${f.error}`)
      }
      if (loaded.length) republish()
    })
    .catch((e: unknown) => {
      for (const x of fresh) requested.delete(x)
      log(1, `DefeatScript: loading extensions failed: ${e}`)
    })
}

async function reloadExtensions() {
  if (!trusted) {
    log(2, "DefeatScript: extensions are not loaded in an untrusted workspace")
    return { loaded: [], failed: [] }
  }
  resetFunctions()
  requested.clear()
  for (const x of listed) requested.add(x)
  const result = await loadExtensions(listed, roots(), { fresh: true })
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

const at = (p: any, fn: (d: Doc, pos: any) => unknown) => {
  const d = live(p.textDocument.uri)
  return d ? fn(d, p.position) : null
}

const withDoc = (p: any, fn: (d: Doc) => unknown) => {
  const d = live(p?.textDocument?.uri)
  return d ? fn(d) : null
}

const commandName = (d: Doc) => {
  const path = pathOf(d.uri)
  return !d.script && path?.endsWith(".ds") && commandFile(path, folders, commandFolders)
    ? basename(path, ".ds")
    : undefined
}

async function* everyDoc(): AsyncGenerator<Doc> {
  for (const uri of docs.keys()) {
    const d = live(uri)
    if (d?.text) yield d
  }
  for await (const f of workspaceFiles(folders)) {
    if (isOpen(f.path)) continue
    const d = doc(pathToFileURL(f.path).href, f.text)
    if ((!d.script || f.text.includes("code")) && active(d)) yield d
    await tick()
  }
}

async function nameUsesEverywhere(t: NameTarget): Promise<NameUse[]> {
  const out: NameUse[] = []
  for await (const d of everyDoc()) out.push(...nameUses(d, t, commandName(d)))
  return out
}

const references = (p: any): Location[] | Promise<Location[]> | null => {
  const d = live(p?.textDocument?.uri)
  if (!d) return null
  const local = localUses(d, p.position)
  if (local) return local
  const t = nameTargetAt(d, p.position)
  return t ? nameUsesEverywhere(t.target).then((list) => list.map(({ uri, range }) => ({ uri, range }))) : []
}

async function renameName(t: NameTarget, newName: string) {
  validName(newName)
  const list = await nameUsesEverywhere(t)
  if (list.some((u) => !u.renamable))
    throw new Error(
      `"${t.name}" is also written where it cannot be renamed safely (a .ds file name or an escaped string)`,
    )
  const changes: Record<string, { range: unknown; newText: string }[]> = {}
  for (const u of list) changes[u.uri] = [...(changes[u.uri] ?? []), { range: u.range, newText: newName }]
  return { changes }
}

const fileSymbols = cachedFiles((path, text) => {
  const d = doc(pathToFileURL(path).href, text)
  return (!d.script || text.includes("code")) && active(d) ? commandSymbols(d, commandName(d)) : []
})

async function workspaceSymbols(query: string) {
  const out: ReturnType<typeof commandSymbols> = []
  const add = (list: typeof out) => {
    for (const s of list) if (matchesQuery(s.name, query)) out.push(s)
    return out.length >= 1000
  }
  for (const uri of docs.keys()) {
    const d = live(uri)
    if (d?.text && add(commandSymbols(d, commandName(d)))) return out
  }
  for await (const f of workspaceFiles(folders, {}, fileSymbols)) {
    if (isOpen(f.path)) continue
    if (add(f.text)) break
    await tick()
  }
  return out
}

const requests: Record<string, (p: any) => unknown> = {
  initialize: (p) => {
    const options = p?.initializationOptions
    allowUnsafe = options?.allowUnsafe === true
    trusted = options?.trusted !== false
    features = featuresOf(options?.features)
    const uri: string | undefined = p?.workspaceFolders?.[0]?.uri ?? p?.rootUri ?? undefined
    root = pathOf(uri) ?? p?.rootPath ?? process.cwd()
    const all: unknown[] = Array.isArray(p?.workspaceFolders) ? p.workspaceFolders.map((f: any) => f?.uri) : [uri]
    folders = all.map(pathOf).filter((x): x is string => x !== undefined)
    if (!folders.length && typeof p?.rootPath === "string") folders = [p.rootPath]
    canWatch = p?.capabilities?.workspace?.didChangeWatchedFiles?.dynamicRegistration === true
    defaultRename = p?.capabilities?.textDocument?.rename?.prepareSupportDefaultBehavior === 1
    canRefreshHints = p?.capabilities?.workspace?.inlayHint?.refreshSupport === true
    argumentNames = options?.inlayHints?.argumentNames !== false
    useCommandFolders(options?.commandFolders)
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
        referencesProvider: true,
        documentHighlightProvider: true,
        workspaceSymbolProvider: true,
        documentFormattingProvider: true,
        documentRangeFormattingProvider: true,
        inlayHintProvider: true,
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
  "textDocument/semanticTokens/full": (p) =>
    features.semanticTokens ? withDoc(p, (d) => (d.script ? null : semanticTokens(d))) : null,
  "textDocument/semanticTokens/range": (p) =>
    features.semanticTokens ? withDoc(p, (d) => (d.script ? null : semanticTokens(d, p.range))) : null,
  "textDocument/documentColor": (p) => (features.colors ? withDoc(p, documentColors) : []),
  "textDocument/colorPresentation": (p) =>
    features.colors ? withDoc(p, (d) => colorPresentations(d, p.color, p.range)) : [],
  "textDocument/documentSymbol": (p) => withDoc(p, documentSymbols),
  "textDocument/prepareRename": (p) =>
    at(p, prepareRename) ??
    at(p, (d, pos) => {
      const t = nameTargetAt(d, pos)
      return t && { range: t.range, placeholder: t.target.name }
    }) ??
    (defaultRename ? { defaultBehavior: true } : null),
  "textDocument/inlayHint": (p) => (argumentNames ? withDoc(p, (d) => inlayHints(d, p?.range)) : []),
  "textDocument/rename": (p) =>
    withDoc(p, (d) => {
      const local = rename(d, p.position, p.newName)
      if (local) return local
      const t = nameTargetAt(d, p.position)
      return t ? renameName(t.target, p.newName) : null
    }),
  "textDocument/references": references,
  "textDocument/documentHighlight": (p) => at(p, (d, pos) => documentHighlights(d, pos, commandName(d))),
  "workspace/symbol": (p) => workspaceSymbols(typeof p?.query === "string" ? p.query : ""),
  "textDocument/formatting": (p) => (features.formatting ? withDoc(p, (d) => formatting(d, p?.options)) : []),
  "textDocument/rangeFormatting": (p) =>
    features.formatting ? withDoc(p, (d) => formatting(d, p?.options, p?.range)) : [],
  "workspace/executeCommand": (p) => {
    if (p?.command === RELOAD) return reloadExtensions()
    throw new Error(`Unknown command ${p?.command}`)
  },
  "defeatscript/functions": () => functionList(),
}

const notifications: Record<string, (p: any) => void> = {
  initialized: () => {
    if (canWatch)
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
    if (features.workspaceDiagnostics) void scanWorkspace()
  },
  exit: () => process.exit(shutdown ? 0 : 1),
  "workspace/didChangeConfiguration": (p) => {
    const settings = p?.settings?.defeatscript
    if (!settings || typeof settings !== "object") return
    const before = { allowUnsafe, features }
    if (typeof settings.allowUnsafe === "boolean") allowUnsafe = settings.allowUnsafe
    features = featuresOf(settings.features)
    const changed = (k: keyof Features) => before.features[k] !== features[k]
    const moved = useCommandFolders(settings.commandFolders)
    if (before.allowUnsafe !== allowUnsafe || moved || changed("diagnostics") || changed("variables")) {
      for (const uri of docs.keys()) publish(uri)
      if (features.workspaceDiagnostics && !changed("workspaceDiagnostics")) void scanWorkspace()
    }
    if (changed("workspaceDiagnostics")) void scanWorkspace()
    const names = settings.inlayHints?.argumentNames !== false
    const refresh = names !== argumentNames && canRefreshHints
    argumentNames = names
    if (refresh) send({ id: "defeatscript/inlayHints", method: "workspace/inlayHint/refresh" })
    useExtensions(settings.extensions)
  },
  "workspace/didChangeWorkspaceFolders": (p) => {
    const removed = new Set((p?.event?.removed ?? []).map((f: any) => pathOf(f?.uri)))
    const added = (p?.event?.added ?? []).map((f: any) => pathOf(f?.uri)).filter(Boolean) as string[]
    folders = [...folders.filter((f) => !removed.has(f)), ...added]
    fileSymbols.clear()
    if (features.workspaceDiagnostics) {
      clearDisk()
      void scanWorkspace()
    }
  },
  "workspace/didChangeWatchedFiles": (p) => {
    forgetImports()
    fileSymbols.clear()
    for (const [uri, d] of docs) if (d.script) publish(uri)
    for (const change of p?.changes ?? []) {
      const path = pathOf(change?.uri)
      if (!path) continue
      if (change.type === 3) forget(pathToFileURL(path).href)
      else recheck(path)
    }
  },
  "textDocument/didOpen": ({ textDocument: t }) => {
    docs.set(t.uri, doc(t.uri, t.text, t.languageId))
    const path = pathOf(t.uri)
    if (path) fromDisk.delete(pathToFileURL(path).href)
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
    const path = pathOf(t.uri)
    if (path) recheck(path)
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
