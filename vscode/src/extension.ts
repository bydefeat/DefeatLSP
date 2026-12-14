import { join } from "node:path"
import { type ExtensionContext, workspace } from "vscode"
import { LanguageClient, TransportKind } from "vscode-languageclient/node"

let client: LanguageClient | undefined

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
      // changes to the settings are sent to the server, which loads newly listed extensions
      synchronize: { configurationSection: "defeatscript" },
      initializationOptions: {
        allowUnsafe: workspace.getConfiguration("defeatscript").get("allowUnsafe"),
        extensions: workspace.getConfiguration("defeatscript").get("extensions"),
      },
    },
  )
  return client.start()
}

export const deactivate = () => client?.stop()
