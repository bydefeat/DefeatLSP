import type { Disposable, Event, ExtensionContext, QuickPickItem, TreeDataProvider } from "vscode"
import * as vscode from "vscode"
import type { LanguageClient } from "vscode-languageclient/node"
import { byModule, type FunctionInfo, functionMarkdown, parseFunctions } from "./docs"

/** The custom request that lists every function the server knows (built-ins and loaded extensions). */
export const FUNCTIONS_REQUEST = "defeatscript/functions"
const FAVORITES_KEY = "defeatscript.favorites"
const DOCS_SCHEME = "defeatscript-function"

const t = (message: string, ...args: (string | number)[]) => vscode.l10n.t(message, ...args)

/** The functions from the server, asked again each time it (re)starts. */
export class FunctionStore {
  private readonly changed = new vscode.EventEmitter<void>()
  readonly onDidChange: Event<void> = this.changed.event
  /** "loading" until the running server answered; "unavailable" when it could not (an older server). */
  state: FunctionInfo[] | "loading" | "unavailable" = "loading"
  private byName = new Map<string, FunctionInfo>()

  constructor(
    private readonly client: LanguageClient,
    private readonly log: (message: string) => void,
  ) {}

  get list(): FunctionInfo[] {
    return Array.isArray(this.state) ? this.state : []
  }

  get(name: string) {
    return this.byName.get(name)
  }

  loading() {
    this.state = "loading"
    this.changed.fire()
  }

  async refresh() {
    if (!this.client.isRunning()) return this.loading()
    try {
      const list = parseFunctions(await this.client.sendRequest(FUNCTIONS_REQUEST))
      if (!list) throw new Error("the response is not a list")
      this.state = list
    } catch (e) {
      this.log(`${FUNCTIONS_REQUEST}: ${e instanceof Error ? e.message : String(e)}`)
      this.state = "unavailable"
    }
    this.byName = new Map(this.list.map((fn) => [fn.name, fn]))
    this.changed.fire()
  }

  dispose() {
    this.changed.dispose()
  }
}

type Node =
  | { type: "group"; id: string; label: string; favorites: boolean; items: FunctionInfo[] }
  | { type: "function"; group: string; fn: FunctionInfo; favorite: boolean }
  | { type: "message"; label: string; icon: string }

class FunctionTree implements TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>()
  readonly onDidChangeTreeData = this.changed.event

  constructor(
    private readonly store: FunctionStore,
    private readonly favorites: () => string[],
  ) {}

  refresh() {
    this.changed.fire(undefined)
  }

  getChildren(node?: Node): Node[] {
    if (node?.type === "group") {
      const favorites = new Set(this.favorites())
      return node.items.map((fn) => ({ type: "function", group: node.id, fn, favorite: favorites.has(fn.name) }))
    }
    if (node) return []
    const { state } = this.store
    if (state === "loading")
      return [{ type: "message", label: t("Waiting for the language server…"), icon: "loading~spin" }]
    if (state === "unavailable")
      return [{ type: "message", label: t("Functions unavailable (update the server)"), icon: "warning" }]
    const favorites = this.favorites().flatMap((name) => this.store.get(name) ?? [])
    const groups: Node[] = byModule(state).map(([module, items]) => ({
      type: "group",
      id: `module:${module}`,
      label: module,
      favorites: false,
      items,
    }))
    if (favorites.length)
      groups.unshift({ type: "group", id: "favorites", label: t("Favorites"), favorites: true, items: favorites })
    return groups
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.type === "message") {
      const item = new vscode.TreeItem(node.label)
      item.iconPath = new vscode.ThemeIcon(node.icon)
      return item
    }
    if (node.type === "group") {
      const item = new vscode.TreeItem(
        node.label,
        node.favorites ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
      )
      item.id = node.id
      item.description = String(node.items.length)
      item.iconPath = new vscode.ThemeIcon(node.favorites ? "star-full" : "symbol-namespace")
      item.contextValue = node.favorites ? "favorites" : "module"
      return item
    }
    const { fn } = node
    const item = new vscode.TreeItem(fn.name)
    item.id = `${node.group}/${fn.name}`
    item.description = fn.tier && fn.tier !== "safe" ? fn.tier : undefined
    item.tooltip = new vscode.MarkdownString(functionMarkdown(fn, t))
    item.iconPath = new vscode.ThemeIcon(node.favorite ? "star-full" : "symbol-function")
    item.contextValue = node.favorite ? "favoriteFunction" : "function"
    item.command = { command: "defeatscript.openFunctionDocs", title: t("Open documentation"), arguments: [fn.name] }
    return item
  }
}

/** The name a command was given: a name, or the tree node it was run on. */
const nameOf = (arg: unknown): string | undefined => {
  if (typeof arg === "string") return arg
  if (typeof arg === "object" && arg !== null && "fn" in arg) return (arg as { fn: FunctionInfo }).fn.name
}

/** The Functions view, its search and the documentation pages. */
export function registerFunctions(context: ExtensionContext, store: FunctionStore): Disposable[] {
  const { globalState } = context
  // favorites follow the user to other machines with Settings Sync
  globalState.setKeysForSync([FAVORITES_KEY])
  const favorites = () => globalState.get<string[]>(FAVORITES_KEY, [])
  const tree = new FunctionTree(store, favorites)
  const setFavorite = async (arg: unknown, on: boolean) => {
    const name = nameOf(arg)
    if (!name) return
    const rest = favorites().filter((n) => n !== name)
    await globalState.update(FAVORITES_KEY, on ? [...rest, name] : rest)
    tree.refresh()
  }

  const docs = new vscode.EventEmitter<vscode.Uri>()
  const docUri = (name: string) => vscode.Uri.from({ scheme: DOCS_SCHEME, path: `/${name}.md` })
  const openDocs = async (arg?: unknown) => {
    const name = nameOf(arg)
    if (!name) return search()
    const uri = docUri(name)
    docs.fire(uri)
    try {
      await vscode.commands.executeCommand("markdown.showPreview", uri)
    } catch {
      // the built-in Markdown extension is disabled: the source of the page then
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true })
    }
  }

  const search = async () => {
    if (store.state === "unavailable") {
      void vscode.window.showWarningMessage(t("Functions unavailable (update the server)"))
      return
    }
    const pick = vscode.window.createQuickPick<QuickPickItem & { name: string }>()
    pick.placeholder = t("Search DefeatScript functions")
    pick.matchOnDescription = true
    pick.matchOnDetail = true
    const fill = () => {
      pick.busy = store.state === "loading"
      const favs = new Set(favorites())
      pick.items = store.list.map((fn) => ({
        name: fn.name,
        label: `${favs.has(fn.name) ? "$(star-full) " : "$(symbol-function) "}${fn.name}`,
        description: fn.module,
        detail: fn.description,
      }))
    }
    fill()
    const listener = store.onDidChange(fill)
    pick.onDidAccept(() => {
      const item = pick.selectedItems[0]
      pick.hide()
      if (item) void openDocs(item.name)
    })
    pick.onDidHide(() => {
      listener.dispose()
      pick.dispose()
    })
    pick.show()
  }

  return [
    vscode.window.registerTreeDataProvider("defeatscript.functions", tree),
    store.onDidChange(() => {
      tree.refresh()
      for (const doc of vscode.workspace.textDocuments) if (doc.uri.scheme === DOCS_SCHEME) docs.fire(doc.uri)
    }),
    vscode.workspace.registerTextDocumentContentProvider(DOCS_SCHEME, {
      onDidChange: docs.event,
      provideTextDocumentContent: (uri) => {
        const name = uri.path.replace(/^\//, "").replace(/\.md$/, "")
        const fn = store.get(name)
        return fn ? functionMarkdown(fn, t) : `# ${name}\n\n${t("Functions unavailable (update the server)")}\n`
      },
    }),
    docs,
    vscode.commands.registerCommand("defeatscript.openFunctionDocs", openDocs),
    vscode.commands.registerCommand("defeatscript.searchFunctions", search),
    vscode.commands.registerCommand("defeatscript.refreshFunctions", () => store.refresh()),
    vscode.commands.registerCommand("defeatscript.addFavorite", (arg) => setFavorite(arg, true)),
    vscode.commands.registerCommand("defeatscript.removeFavorite", (arg) => setFavorite(arg, false)),
  ]
}
