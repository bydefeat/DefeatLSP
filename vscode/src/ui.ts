import { basename } from "node:path"
import type { Disposable, ExtensionContext, TextDocument, TextEditor } from "vscode"
import * as vscode from "vscode"
import type { LanguageClient } from "vscode-languageclient/node"
import * as lsp from "vscode-languageclient/node"
import { type Activity, RichPresence } from "./discord"
import { FunctionStore, registerFunctions } from "./functions"
import { type CodeRange, codeRanges, rangeAt, toggleComment } from "./scan"

const SCRIPT_LANGUAGES = new Set(["typescript", "javascript", "typescriptreact", "javascriptreact"])
/** Past this size a TS/JS file is not scanned for code: strings on every cursor move. */
const MAX_SCAN = 1_000_000

const t = (message: string, ...args: (string | number)[]) => vscode.l10n.t(message, ...args)

const scans = new WeakMap<TextDocument, { version: number; ranges: CodeRange[] }>()
/** The `code:` strings of a TS/JS document, scanned once per version. */
function rangesOf(doc: TextDocument): CodeRange[] {
  if (!SCRIPT_LANGUAGES.has(doc.languageId)) return []
  const cached = scans.get(doc)
  if (cached?.version === doc.version) return cached.ranges
  const text = doc.getText()
  const ranges = text.length > MAX_SCAN ? [] : codeRanges(text)
  scans.set(doc, { version: doc.version, ranges })
  return ranges
}

const hasScript = (doc: TextDocument) => doc.languageId === "defeatscript" || rangesOf(doc).length > 0

/** Keeps the `defeatscript.inCode` context key: the cursor is in a `code:` string of a TS/JS file. */
function trackInCode(): Disposable[] {
  let last: boolean | undefined
  const update = (editor: TextEditor | undefined = vscode.window.activeTextEditor) => {
    const doc = editor?.document
    const value = !!doc && !!editor && rangeAt(rangesOf(doc), doc.offsetAt(editor.selection.active)) !== undefined
    if (value === last) return
    last = value
    void vscode.commands.executeCommand("setContext", "defeatscript.inCode", value)
  }
  update()
  return [
    vscode.window.onDidChangeActiveTextEditor((e) => update(e)),
    vscode.window.onDidChangeTextEditorSelection((e) => update(e.textEditor)),
  ]
}

/** `$c[ ... ]` around, or off, the code at each cursor; in .ds files and outside code, the block comment. */
async function toggle(editor: TextEditor) {
  const doc = editor.document
  const edits =
    doc.languageId === "defeatscript"
      ? []
      : toggleComment(
          doc.getText(),
          rangesOf(doc),
          editor.selections.map((s) => ({ start: doc.offsetAt(s.start), end: doc.offsetAt(s.end) })),
        )
  if (!edits.length) return vscode.commands.executeCommand("editor.action.blockComment")
  await editor.edit((b) => {
    for (const e of edits) b.replace(new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.text)
  })
}

/** Turns on `defeatscript.allowUnsafe`: for the workspace when it is trusted, else for the user. */
async function allowUnsafe() {
  const config = vscode.workspace.getConfiguration("defeatscript")
  if (vscode.workspace.isTrusted && vscode.workspace.workspaceFolders?.length) {
    await config.update("allowUnsafe", true, vscode.ConfigurationTarget.Workspace)
    void vscode.window.showInformationMessage(t("Unsafe functions are now allowed in this workspace."))
  } else {
    await config.update("allowUnsafe", true, vscode.ConfigurationTarget.Global)
    if (!vscode.workspace.isTrusted)
      void vscode.window.showWarningMessage(
        t(
          "This workspace is not trusted, so unsafe functions are now allowed in your user settings, for every workspace.",
        ),
      )
    else void vscode.window.showInformationMessage(t("Unsafe functions are now allowed in your user settings."))
  }
  if (vscode.workspace.getConfiguration("defeatscript").get("allowUnsafe") !== true)
    void vscode.window.showWarningMessage(t("A workspace setting still sets defeatscript.allowUnsafe to false."))
}

/** The status bar item: the server's state, the number of functions, a click opens the output. */
function statusBar(client: LanguageClient, store: FunctionStore): Disposable[] {
  const item = vscode.window.createStatusBarItem("defeatscript.status", vscode.StatusBarAlignment.Right, 100)
  item.name = "DefeatScript"
  item.command = "defeatscript.showOutput"
  let started = false
  const render = () => {
    const state = client.state
    if (state === lsp.State.Starting) started = true
    const [icon, label] =
      state === lsp.State.Running
        ? ["$(symbol-function)", t("ready")]
        : state === lsp.State.Starting
          ? ["$(loading~spin)", t("starting")]
          : started
            ? ["$(error)", t("stopped")]
            : ["$(symbol-function)", t("starting")]
    item.text = `${icon} DefeatScript`
    const lines = [t("DefeatScript language server: {0}", label)]
    if (Array.isArray(store.state)) lines.push(t("{0} functions", store.state.length))
    lines.push("", t("Click to show the output"))
    item.tooltip = new vscode.MarkdownString(lines.join("  \n"))
    item.backgroundColor = icon === "$(error)" ? new vscode.ThemeColor("statusBarItem.errorBackground") : undefined
    item.show()
  }
  render()
  return [item, client.onDidChangeState(render), store.onDidChange(render)]
}

/**
 * Commands the server may also offer (as executeCommandProvider commands, which the language client then
 * registers itself): ours is only registered while the running server does not, so the two never clash.
 */
function clientCommands(client: LanguageClient, own: Record<string, (...args: any[]) => unknown>): Disposable[] {
  const registered = new Map<string, Disposable>()
  const sync = () => {
    const starting = client.state === lsp.State.Starting
    const offered = client.initializeResult?.capabilities.executeCommandProvider?.commands ?? []
    for (const [id, run] of Object.entries(own)) {
      const mine = registered.get(id)
      if ((starting || offered.includes(id)) && mine) {
        mine.dispose()
        registered.delete(id)
      } else if (!starting && !offered.includes(id) && !mine)
        registered.set(id, vscode.commands.registerCommand(id, run))
    }
  }
  sync()
  return [
    client.onDidChangeState(sync),
    {
      dispose: () => {
        for (const d of registered.values()) d.dispose()
      },
    },
  ]
}

function richPresence(log: (message: string) => void): Disposable[] {
  let rpc: RichPresence | undefined
  let id = ""
  let start = Date.now()
  let warned = ""
  const update = () => {
    const config = vscode.workspace.getConfiguration("defeatscript.richPresence")
    const clientId = String(config.get("clientId") ?? "").trim()
    if (config.get("enabled") !== true || !clientId) {
      rpc?.dispose()
      rpc = undefined
      return
    }
    if (!/^\d{15,25}$/.test(clientId)) {
      if (warned !== clientId) log(`Discord Rich Presence: "${clientId}" is not a Discord application id`)
      warned = clientId
      return
    }
    if (!rpc || id !== clientId) {
      rpc?.dispose()
      rpc = new RichPresence(clientId, log)
      id = clientId
      start = Date.now()
    }
    const doc = vscode.window.activeTextEditor?.document
    let activity: Activity | null = null
    if (doc && hasScript(doc)) {
      activity = { details: t("Editing a DefeatScript file"), timestamps: { start } }
      // the file name is only ever sent when the user asked for it
      if (config.get("showFileName") === true) activity.state = basename(doc.fileName)
    }
    void rpc.setActivity(activity)
  }
  update()
  return [
    vscode.window.onDidChangeActiveTextEditor(update),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("defeatscript.richPresence") && update()),
    { dispose: () => rpc?.dispose() },
  ]
}

/** Everything around the language client: commands, status bar, Functions view, comments, Rich Presence. */
export function registerUi(context: ExtensionContext, client: LanguageClient) {
  const log = (message: string) => client.outputChannel.appendLine(message)
  const store = new FunctionStore(client, log)
  context.subscriptions.push(
    store,
    client.onDidChangeState((e) => {
      if (e.newState === lsp.State.Running) void store.refresh()
      else store.loading()
    }),
    ...statusBar(client, store),
    ...registerFunctions(context, store),
    ...trackInCode(),
    ...richPresence(log),
    ...clientCommands(client, {
      "defeatscript.allowUnsafe": allowUnsafe,
      "defeatscript.reloadExtensions": async () => {
        if (!vscode.workspace.isTrusted) {
          void vscode.window.showWarningMessage(t("Extensions are only loaded once the workspace is trusted."))
          return
        }
        if (!client.isRunning()) {
          void vscode.window.showWarningMessage(t("The DefeatScript language server is not running."))
          return
        }
        try {
          await client.sendRequest(lsp.ExecuteCommandRequest.type, {
            command: "defeatscript.reloadExtensions",
            arguments: [],
          })
          void store.refresh()
          void vscode.window.showInformationMessage(t("DefeatScript extensions reloaded."))
        } catch (e) {
          void vscode.window.showErrorMessage(
            t("The language server could not reload extensions: {0}", e instanceof Error ? e.message : String(e)),
          )
        }
      },
    }),
    vscode.commands.registerCommand("defeatscript.restartServer", async () => {
      try {
        await client.restart()
      } catch (e) {
        void vscode.window.showErrorMessage(
          t("Could not restart the DefeatScript language server: {0}", e instanceof Error ? e.message : String(e)),
        )
      }
    }),
    vscode.commands.registerCommand("defeatscript.showOutput", () => client.outputChannel.show(true)),
    vscode.commands.registerTextEditorCommand("defeatscript.toggleComment", (editor) => void toggle(editor)),
  )
}
