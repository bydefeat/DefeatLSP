import { expect, mock, test } from "bun:test"

// a stand-in for the parts of VSCode and vscode-languageclient the extension uses
const state = {
  trusted: false,
  config: { allowUnsafe: true, extensions: ["@bydefeat/defeat.canvas", "./src/functions.js"] } as Record<
    string,
    unknown
  >,
  onConfig: [] as ((e: { affectsConfiguration: (s: string) => boolean }) => void)[],
  onTrust: [] as (() => void)[],
  sent: [] as [string, any][],
  restarts: 0,
  options: undefined as any,
}

mock.module("vscode", () => ({
  workspace: {
    get isTrusted() {
      return state.trusted
    },
    getConfiguration: () => ({ get: (key: string) => state.config[key] }),
    onDidChangeConfiguration: (f: (typeof state.onConfig)[number]) => state.onConfig.push(f),
    onDidGrantWorkspaceTrust: (f: () => void) => state.onTrust.push(f),
  },
}))

mock.module("vscode-languageclient/node", () => ({
  TransportKind: { stdio: 0 },
  LanguageClient: class {
    constructor(_id: string, _name: string, _server: unknown, options: unknown) {
      state.options = options
    }
    start = async () => {}
    stop = async () => {}
    isRunning = () => true
    restart = async () => {
      state.restarts++
    }
    sendNotification = async (method: string, params: unknown) => {
      state.sent.push([method, params])
    }
  },
}))

test("an untrusted workspace sends no extensions, even user-level ones, until trust is granted", async () => {
  const { activate } = await import("../vscode/src/extension")
  // this mock has no window: the UI part fails and is logged, the language client still starts
  const logError = console.error
  console.error = () => {}
  try {
    await activate({ extensionPath: "/ext", subscriptions: [] } as any)
  } finally {
    console.error = logError
  }
  const init = () =>
    typeof state.options.initializationOptions === "function"
      ? state.options.initializationOptions()
      : state.options.initializationOptions
  // the server is told it is untrusted, and is sent nothing to load
  expect(init()).toEqual({ allowUnsafe: true, extensions: [], trusted: false })
  // synchronize.configurationSection would send the section as it is
  expect(state.options.synchronize?.configurationSection).toBeUndefined()
  for (const f of state.onConfig) f({ affectsConfiguration: (s) => s === "defeatscript" })
  expect(state.sent).toEqual([
    ["workspace/didChangeConfiguration", { settings: { defeatscript: { allowUnsafe: true, extensions: [] } } }],
  ])
  // trust granted: the server starts again, trusted and with the extensions
  state.trusted = true
  for (const f of state.onTrust) f()
  expect(state.restarts).toBe(1)
  expect(init()).toEqual({
    allowUnsafe: true,
    extensions: ["@bydefeat/defeat.canvas", "./src/functions.js"],
    trusted: true,
  })
  for (const f of state.onConfig) f({ affectsConfiguration: (s) => s === "defeatscript" })
  expect(state.sent.at(-1)?.[1].settings.defeatscript.extensions).toEqual([
    "@bydefeat/defeat.canvas",
    "./src/functions.js",
  ])
})
