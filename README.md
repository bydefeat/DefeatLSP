# @bydefeat/lsp

Language server and VSCode extension for DefeatScript.

## Install

```sh
bun install
bun run build
```

- Server: `node dist/server.mjs` speaks LSP over stdio. Use it from any editor.
- VSCode: `bun run --cwd vscode package` builds a `.vsix` (needs network for `vsce`), then use "Extensions: Install from VSIX". For development, open `vscode/` in VSCode and press F5.

Setting `defeatscript.allowUnsafe` (passed as `initializationOptions.allowUnsafe`, updated by `workspace/didChangeConfiguration`) stops unsafe functions from being reported.

Setting `defeatscript.extensions` (passed as `initializationOptions.extensions`) lists packages or files whose functions are checked, completed and documented like built-ins, for example `["@bydefeat/defeatdb", "@bydefeat/canvas", "./src/functions.js"]`. Names resolve from the workspace folder, ESM-only packages (the `import` export condition) and package folders (through their `package.json`) included. From each module the server takes every exported extension, module or array of functions, and calls an export named `definitions` if there is one. A module that cannot be loaded is logged in the output panel. Entries added later (`workspace/didChangeConfiguration` with a `defeatscript` section, which the VSCode extension sends) are loaded then; removing one takes a server restart. Loading an extension runs its code, so VSCode ignores the workspace value of this setting in untrusted workspaces.

## Features

- Diagnostics on open and change, using the library's parser and checker against stdlib plus all built-in Discord modules.
- Completion of `$functions` with argument snippets, and of enum values inside enum arguments.
- Hover with signature, tier and module. Signature help with the active argument.
- Go to definition for `$fn` / `$localFunction` names in the same document.
- Works in `.ds` files and in `code: "..."`, `code: '...'` and ``code: `...` `` literals inside TS/JS files (also with a quoted key, `"code": "..."`). Template literals with `${}` are skipped.
- Highlighting for `.ds` files and for `code:` strings in TS/JS, quoted keys (`"code":`, `'code':`) included (injection grammar).

## Tests

```sh
bun test
```
