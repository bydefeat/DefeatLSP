import { join } from "node:path"
import { type ExtensionContext, workspace } from "vscode"
import { LanguageClient } from "vscode-languageclient/node"

let client: LanguageClient | undefined

export function activate(context: ExtensionContext) {
  const server = { command: "node", args: [join(context.extensionPath, "dist", "server.mjs")] }
  client = new LanguageClient(
    "defeatscript",
    "DefeatScript",
    { run: server, debug: server },
    {
      documentSelector: ["defeatscript", "typescript", "javascript", "typescriptreact", "javascriptreact"].map(
        (language) => ({ language }),
      ),
      initializationOptions: { allowUnsafe: workspace.getConfiguration("defeatscript").get("allowUnsafe") },
    },
  )
  return client.start()
}

export const deactivate = () => client?.stop()
