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

Setting `defeatscript.extensions` (passed as `initializationOptions.extensions`) lists packages or files whose functions are checked, completed and documented like built-ins, for example `["@bydefeat/defeatdb", "@bydefeat/canvas", "./src/functions.js"]`. Names resolve from the workspace folder, ESM-only packages (the `import` export condition) and package folders (through their `package.json`) included; without `exports`, `module` or `main` is found as `require()` finds it (`"main": "lib/index"` and `"main": "lib"` work, as do `.mjs` and `.cjs` files), then `index.js`. From each module the server takes every exported extension, module or array of functions, and calls an export named `definitions` if there is one. Each function is checked (a `$name`, a `run` function, `args` a list of arguments with known kinds, enum values, ...); one with a bad shape is skipped and the others still load. A module that cannot be loaded, or a skipped function, is logged in the output panel. Entries added later (`workspace/didChangeConfiguration` with a `defeatscript` section, which the VSCode extension sends) are loaded then; removing one takes a server restart.

Loading an extension runs its code. With `initializationOptions.trusted: false` the server loads none, whatever `initializationOptions` or a later configuration change lists; only `initialize` sets it, and it defaults to `true` for other editors. The VSCode extension sends `trusted: false` in an untrusted workspace and no extensions at all, the user setting included (VSCode itself only holds back the workspace value), then restarts the server once the workspace is trusted.

## Features

- Diagnostics on open and change, using the library's parser and checker against stdlib plus all built-in Discord modules.
- Completion of `$functions` with argument snippets, and of enum values inside enum arguments.
- Hover with signature, tier and module. Signature help with the active argument.
- Go to definition for `$fn` / `$localFunction` names in the same document.
- Works in `.ds` files and in `code: "..."`, `code: '...'` and ``code: `...` `` literals inside TS/JS files (also with a quoted key, `"code": "..."`). Only an object key counts (after `{` or `,`): `cond ? code : "..."` does not, nor does `code:` in a comment, a string or a template literal. Template literals with `${}` are skipped; line breaks in a template reach the checker as `\n`, as JavaScript reads them, also in CRLF files.
- Highlighting for `.ds` files and for `code:` strings in TS/JS, quoted keys (`"code":`, `'code':`) included (injection grammar). An unclosed `$c[` or `[` in such a string ends at its closing quote instead of colouring the rest of the file.

## Tests

```sh
bun test
```
