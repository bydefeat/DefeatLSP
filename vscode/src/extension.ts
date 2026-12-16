import { join } from "node:path"
import { type ExtensionContext, type FileSystemWatcher, workspace } from "vscode"
import { LanguageClient, TransportKind } from "vscode-languageclient/node"
import { features } from "./features"
import { registerUi } from "./ui"

let client: LanguageClient | undefined

export function settings() {
  const config = workspace.getConfiguration("defeatscript")
  const extensions = config.get<unknown>("extensions")
  return {
    allowUnsafe: config.get<unknown>("allowUnsafe") === true,
    extensions: workspace.isTrusted && Array.isArray(extensions) ? extensions : [],
    commandFolders: config.get<unknown>("commandFolders"),
    features: features((key) => config.get<unknown>(key)),
  }
}

const WATCHED = "**/*.{ds,ts,js,mjs,cjs,tsx,jsx}"

export function activate(context: ExtensionContext) {
  let watcher: FileSystemWatcher | undefined
  const server = { module: join(context.extensionPath, "dist", "server.mjs"), transport: TransportKind.stdio }
  client = new LanguageClient(
    "defeatscript",
    "DefeatScript",
    { run: server, debug: server },
    {
      documentSelector: ["defeatscript", "typescript", "javascript", "typescriptreact", "javascriptreact"].map(
        (language) => ({ language }),
      ),
      initializationOptions: () => ({ ...settings(), trusted: workspace.isTrusted }),
      synchronize: {
        get fileEvents() {
          if (!watcher) {
            watcher = workspace.createFileSystemWatcher(WATCHED)
            context.subscriptions.push(watcher)
          }
          return watcher
        },
      },
    },
  )
  context.subscriptions.push(
    workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("defeatscript") && client?.isRunning())
        void client.sendNotification("workspace/didChangeConfiguration", { settings: { defeatscript: settings() } })
    }),
    workspace.onDidGrantWorkspaceTrust(() => void client?.restart()),
  )
  try {
    registerUi(context, client)
  } catch (e) {
    console.error("DefeatScript: could not set up the commands and views", e)
  }
  return client.start()
}

export const deactivate = () => client?.stop()
