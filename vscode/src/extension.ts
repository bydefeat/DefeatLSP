import { join } from "node:path"
import { type ExtensionContext, workspace } from "vscode"
import { LanguageClient, TransportKind } from "vscode-languageclient/node"

let client: LanguageClient | undefined

/**
 * The settings the server gets. Loading an extension runs its code, and a package name or path resolves from
 * the workspace folder and its node_modules, so in an untrusted workspace no extension is sent at all, even
 * one listed in the user settings (VSCode only holds back the workspace value of a restricted setting).
 */
export function settings() {
  const config = workspace.getConfiguration("defeatscript")
  const extensions = config.get<unknown>("extensions")
  return {
    allowUnsafe: config.get<unknown>("allowUnsafe") === true,
    extensions: workspace.isTrusted && Array.isArray(extensions) ? extensions : [],
  }
}

export function activate(context: ExtensionContext) {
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
  return client.start()
}

export const deactivate = () => client?.stop()
