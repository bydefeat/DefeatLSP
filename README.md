# @bydefeat/lsp

Language server and VSCode extension for DefeatScript.

## Install

```sh
bun install
bun run build
```

- Server: `node dist/server.mjs` speaks LSP over stdio. Use it from any editor.
- VSCode: `bun run --cwd vscode package` builds a `.vsix` (needs network for `vsce`), then use "Extensions: Install from VSIX". For development, open `vscode/` in VSCode and press F5.

Setting `defeatscript.allowUnsafe` (passed as `initializationOptions.allowUnsafe`) stops unsafe functions from being reported.

## Features

- Diagnostics on open and change, using the library's parser and checker against stdlib plus all built-in Discord modules.
- Completion of `$functions` with argument snippets, and of enum values inside enum arguments.
- Hover with signature, tier and module. Signature help with the active argument.
- Go to definition for `$fn` / `$localFunction` names in the same document.
- Works in `.ds` files and in `code: "..."`, `code: '...'` and ``code: `...` `` literals inside TS/JS files. Template literals with `${}` are skipped.
- Highlighting for `.ds` files and for `code:` strings in TS/JS (injection grammar).

## Tests

```sh
bun test
```
