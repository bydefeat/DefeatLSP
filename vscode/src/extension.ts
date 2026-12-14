import { join } from "node:path"
import { type ExtensionContext, type FileSystemWatcher, workspace } from "vscode"
import { LanguageClient, TransportKind } from "vscode-languageclient/node"
import { features } from "./features"
import { registerUi } from "./ui"

let client: LanguageClient | undefined

/**
 * The settings the server gets. Loading an extension runs its code, and a package name or path resolves from
 * the workspace folder and its node_modules, so in an untrusted workspace no extension is sent at all, even
 * one listed in the user settings (VSCode only holds back the workspace value of a restricted setting).
 * The feature toggles (`features`, left out while all are at their defaults) run no code and are sent either way.
 */
export function settings() {
  const config = workspace.getConfiguration("defeatscript")
  const extensions = config.get<unknown>("extensions")
  return {
    allowUnsafe: config.get<unknown>("allowUnsafe") === true,
    extensions: workspace.isTrusted && Array.isArray(extensions) ? extensions : [],
    features: features((key) => config.get<unknown>(key)),
  }
}

/** Files of the workspace changed outside the editor are sent to the server, for workspace diagnostics. */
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
      // read at every start; with trusted: false the server refuses to load any extension, whatever it is sent
      initializationOptions: () => ({ ...settings(), trusted: workspace.isTrusted }),
      // no synchronize.configurationSection: it sends the section as it is, extensions included, untrusted or not
      synchronize: {
        // made when the client reads it, as it starts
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
    // changes to the settings are sent to the server, which loads newly listed extensions
    workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("defeatscript") && client?.isRunning())
        void client.sendNotification("workspace/didChangeConfiguration", { settings: { defeatscript: settings() } })
    }),
    // the server was started untrusted and loads nothing until it is started again
    workspace.onDidGrantWorkspaceTrust(() => void client?.restart()),
  )
  // before start, so the status bar and the commands see it starting. The language features do not need any
  // of it: they still start if it fails
  try {
    registerUi(context, client)
  } catch (e) {
    console.error("DefeatScript: could not set up the commands and views", e)
  }
  return client.start()
}

export const deactivate = () => client?.stop()
