<p align="center">
  <img src=".github/icon.svg" alt="DefeatLSP" width="128" height="128">
</p>

<h1 align="center">@bydefeat/defeat.lsp</h1>

<p align="center">
  Language server and VS Code extension for <a href="https://github.com/bydefeat/DefeatScript">DefeatScript</a>.
</p>

<p align="center">
  <a href="https://github.com/bydefeat/DefeatLSP/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/bydefeat/DefeatLSP?style=for-the-badge&labelColor=18181b&color=002afe&logo=github&label=release"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/bydefeat/DefeatLSP?style=for-the-badge&labelColor=18181b&color=71717a"></a>
  <a href="https://discord.defeat.vn"><img alt="Discord" src="https://img.shields.io/badge/Discord-Join%20us-5865F2?style=for-the-badge&labelColor=18181b&logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://docs.defeat.vn/defeat-lsp">Documentation</a> ·
  <a href="https://github.com/bydefeat/DefeatLSP/releases">Releases</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

## Install

- VSCode: install [DefeatScript](https://marketplace.visualstudio.com/items?itemName=bydefeat.defeatscript) (`bydefeat.defeatscript`) from the Marketplace. Open VSX (VSCodium, Cursor, Windsurf) is coming. Each [GitHub release](https://github.com/bydefeat/DefeatLSP/releases) also has the `.vsix`, for "Extensions: Install from VSIX".
- Other editors: `npm i -g @bydefeat/defeat.lsp` installs the `defeat-lsp` command, which speaks LSP over stdio (`--stdio` is accepted and ignored). Without installing: `npx -y @bydefeat/defeat.lsp --stdio`. Needs Node.js 22.13 or later.

From source:

```sh
bun install
bun run build
```

`node dist/server.mjs` is the server; `bun run --cwd vscode package` builds a `.vsix` (needs network for `vsce`). For development, open `vscode/` in VSCode and press F5.

Setting `defeatscript.allowUnsafe` (passed as `initializationOptions.allowUnsafe`, updated by `workspace/didChangeConfiguration`) stops unsafe functions from being reported.

Setting `defeatscript.extensions` (passed as `initializationOptions.extensions`) lists packages or files whose functions are checked, completed and documented like built-ins, for example `["@bydefeat/defeat.db", "@bydefeat/defeat.canvas", "./src/functions.js"]`. Names resolve from each workspace folder in turn (the first that has it wins), ESM-only packages (the `import` export condition) and package folders (through their `package.json`) included; without `exports`, `module` or `main` is found as `require()` finds it (`"main": "lib/index"` and `"main": "lib"` work, as do `.mjs` and `.cjs` files), then `index.js`. From each module the server takes every exported extension, module or array of functions, and calls an export named `definitions` if there is one. Each function is checked (a `$name`, a `run` function, `args` a list of arguments with known kinds, enum values, ...); one with a bad shape is skipped and the others still load. A module that cannot be loaded, or a skipped function, is logged in the output panel. Entries added later (`workspace/didChangeConfiguration` with a `defeatscript` section, which the VSCode extension sends) are loaded then; removing one, or picking up a changed extension file, takes `workspace/executeCommand` `defeatscript.reloadExtensions` (it forgets every extension function and imports the listed ones again, bypassing the module cache for each entry file) or a server restart. Go to definition on an extension's function opens its module file at the line with `name: "$x"`.

Setting `defeatscript.commandFolders` (passed as `initializationOptions.commandFolders`, updated by `workspace/didChangeConfiguration`; default `["commands"]`) lists folders, relative to a workspace folder, whose JS/TS files are DefeatScript commands. Elsewhere a JS/TS file is only checked when it imports `@bydefeat/defeatscript` (`import`, `export ... from`, `require` or `import()`), or imports a local module that does; other files get no diagnostics, hover, outline or completion, so an unrelated `{ type: "...", code: "..." }` is left alone.

Loading an extension runs its code. With `initializationOptions.trusted: false` the server loads none, whatever `initializationOptions` or a later configuration change lists; only `initialize` sets it, and it defaults to `true` for other editors. The VSCode extension sends `trusted: false` in an untrusted workspace and no extensions at all, the user setting included (VSCode itself only holds back the workspace value), then restarts the server once the workspace is trusted.

## Features

- Diagnostics on open and change, using the library's parser and checker against stdlib plus all built-in Discord modules.
- Completion of `$functions` with argument snippets, and of enum values inside enum arguments.
- Hover with signature, tier and module. Signature help with the active argument.
- Inlay hints (`inlayHintProvider`): the parameter name before each argument of a call to a function with more than one argument, for example `$sendMessage[id: 123;content: hi]`. Names come from the parameters of the function's `run`; an argument that is empty or already reads as its name gets none, nor do arguments past the last parameter or of functions whose `run` has one-letter names (minified code). Setting `inlayHints.argumentNames` (`initializationOptions.inlayHints.argumentNames` or `settings.defeatscript.inlayHints.argumentNames`, default `true`) turns them off; the server asks the client to refresh when the client supports `workspace/inlayHint/refresh`.
- Go to definition for `$fn` / `$localFunction` names in the same document, and for extension functions into their source file.
- Every diagnostic has a stable `code` (below) and, where a fix needs it, `data`. Quick fixes (`codeActionProvider`, kind `quickfix`): "Did you mean `$x`?" (up to three close names), insert the missing `]` (at the end of the line or of the code, as many as make it parse), replace an invalid enum value (closest first), remove extra arguments, replace an unknown event, remove an unused `$let` whose value runs nothing, and "Allow unsafe functions" (the command `defeatscript.allowUnsafe`, run by the client).
- Variables: a `$let` nothing reads is a hint (faded), a `$get` of a name nothing sets a warning. Names are compared within one code region (each `code:` string is its own script); `$env` reads and `$get` inside a code argument of an extension function are not reported, as the host or the extension may set those variables; the checks stay quiet when they cannot be sure (a name built at run time, a name also given as plain text to another function such as a `$loop` or `$try` variable or a `$fn` parameter, code that does not parse).
- Folding (`foldingRangeProvider`) of calls whose brackets span lines, `$c[...]` as comments.
- Semantic tokens (`semanticTokensProvider`, full and range) for `.ds` files. Legend: types `function`, `variable`, `number`, `operator`, `comment`, `string`, `keyword`, `parameter`, `event`; modifiers `unknown`, `unsafe` (unsafe or admin tier), `deprecated`, `declaration`, `defaultLibrary` (stdlib and built-in modules). In TS/JS files the server answers `null`: an editor shows one provider's tokens per document, and there it is TypeScript's.
- Colours (`colorProvider`): the colour arguments of `$color`, `$addContainer`, `$addRole`, `$editRole`, `$editRoleColors` (Discord colour names, hex, numbers) and any argument that is exactly `#rrggbb` or `#rgb`; the picker writes back hex, or a number where one was.
- Hover also explains the `$!` / `$#` flags and the operators of conditions (`==`, `!=`, `<`, `<=`, `>`, `>=`, `&&`, `||`, `!`). In TS/JS, the `type: "..."` next to a `code:` is checked against DefeatScript's events (`unknown-event`), completed, and its hover shows the gateway dispatch and the intents it needs. `true`/`false` complete in boolean arguments.
- Outline (`documentSymbolProvider`): `$fn` / `$localFunction` definitions, and in TS/JS each `code:` named by its object's `name:` (or `type:`). Rename (`renameProvider` with `prepareRename`) of a variable or a local function within one code region; refused when a name might be used in a way the server cannot see.
- References (`referencesProvider`) and highlights (`documentHighlightProvider`): variables and local functions within their code region; stored variables (`$setGlobalVar`/`$getUserVar`/`$deleteGuildVar`..., one namespace per scope) and command names (an object's `name:`, the name argument of `$commandInfo`, a `.ds` file in a command folder) across open documents and workspace files (the files of workspace diagnostics, at most 2000). Rename also covers stored variables and command names in every file, refused when a use is escaped in a string or the command is a `.ds` file.
- Workspace symbols (`workspaceSymbolProvider`): the commands of the workspace, `.ds` files of the command folders by file name and `code:` objects by `name:` (or `type:`), filtered by the query as a subsequence, at most 1000.
- Formatting (`documentFormattingProvider`, `documentRangeFormattingProvider`): only whitespace that cannot reach the output, since line breaks and indentation are text in DefeatScript. Lines inside conditions (`expr`/`lazyExpr` arguments, outside `"quoted"` operands and escapes) and inside `$c[...]` are indented by call nesting (a leading `]` one level less) with the client's `tabSize`/`insertSpaces`, their trailing spaces removed. In a template literal, indentation starts from the line of the `code:`; quoted JS strings are not changed. Idempotent. Setting `features.formatting` (default `true`).
- Custom request `defeatscript/functions`: every known function (`name`, `description`, `module`, `tier`, `args` with `kind`, `optional`, `rest`, `values`).
- Settings `initializationOptions.features` and `workspace/didChangeConfiguration` `settings.defeatscript.features`: `diagnostics`, `completion`, `hover`, `signatureHelp`, `folding`, `semanticTokens`, `colors`, `quickFixes`, `variables`, `formatting` (default `true`) and `workspaceDiagnostics` (default `false`). A missing `features` means all defaults.
- Workspace diagnostics (with `workspaceDiagnostics`): every `.ds`, `.ts`, `.js`, `.mjs`, `.cjs`, `.tsx`, `.jsx` (and `.mts`, `.cts`) file of the workspace folders that is not open is checked from disk, one at a time so requests are still answered, skipping `node_modules`, `dist`, `out`, `build`, `coverage`, hidden folders, declaration files and files over 1 MB, at most 2000 files (past that, a warning is logged). Only files with problems are published. The server registers `workspace/didChangeWatchedFiles` when the client allows dynamic registration; changed files are checked again, deleted ones cleared, closed ones checked from disk.
- Works in `.ds` files and in `code: "..."`, `code: '...'` and ``code: `...` `` literals inside TS/JS files that use DefeatScript (see `defeatscript.commandFolders`; also with a quoted key, `"code": "..."`). Only an object key counts (after `{` or `,`): `cond ? code : "..."` does not, nor does `code:` in a comment, a string or a template literal. Template literals with `${}` are skipped; line breaks in a template reach the checker as `\n`, as JavaScript reads them, also in CRLF files.
- Highlighting for `.ds` files and for `code:` strings in TS/JS, quoted keys (`"code":`, `'code':`) included (injection grammar). An unclosed `$c[` or `[` in such a string ends at its closing quote instead of colouring the rest of the file.

### Diagnostic codes

| Code | Severity | Meaning |
| --- | --- | --- |
| `unknown-function` | warning | No such function (`data.name`); an extension may not be loaded. |
| `unclosed-bracket` | error | A `[` is never closed. |
| `arg-type` | error | A number or boolean argument is not one (`data.index` from 0, `data.kind`). |
| `arity` | error | Too few or too many arguments (`data.min` or `data.max`). |
| `unknown-enum` | error | A value not among the allowed ones (`data.index`, `data.values`). |
| `unsafe` | error | An unsafe function while `allowUnsafe` is off. |
| `syntax` | error | A condition that does not parse, and other syntax errors. |
| `nesting` | error | Code nested too deeply. |
| `unknown-event` | warning | A `type:` that is no DefeatScript event (`data.suggestions`). |
| `unused-variable` | hint | A `$let` nothing reads. |
| `undefined-variable` | warning | A `$get` of a name nothing sets in its code region. |

## VS Code extension

- Commands (palette, category "DefeatScript"): Restart Language Server, Reload Extensions (sends `workspace/executeCommand` `defeatscript.reloadExtensions`; nothing is loaded in an untrusted workspace), Allow Unsafe Functions (sets `defeatscript.allowUnsafe` for the workspace when it is trusted, else in the user settings with a warning; a quick fix can run it), Show Output, Toggle `$c[ ]` Comment, Search Functions.
- A status bar item shows the server's state (starting, ready, stopped) and, when the server lists them, how many functions it knows; a click opens the output.
- Functions view (activity bar, "DefeatScript"): every function by module, a Favorites group (kept with Settings Sync), search, and a documentation page per function (signature, description, tier, module, arguments) in the Markdown preview. It asks the server with the custom request `defeatscript/functions`; an older server shows "Functions unavailable (update the server)".
- Comments: in `.ds` files Toggle Block Comment (<kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>A</kbd>) writes `$c[ ... ]`. In a `code:` string of a TS/JS file the same keys run Toggle `$c[ ]` Comment instead: each line (or the selection) inside the string is wrapped in, or taken out of, `$c[ ... ]`.
- The extension starts when the workspace has a `.ds` file or `node_modules/@bydefeat/defeatscript`, when a `.ds` file opens, or when one of its commands or views is used.
- Suggestions while typing inside strings are turned on for TypeScript and JavaScript (`editor.quickSuggestions.strings`), so completion shows up in `code:` strings. Set it back to `"off"` per language to undo.
- `defeatscript.features.*` turns single features off: `diagnostics`, `completion`, `hover`, `signatureHelp`, `folding`, `semanticTokens`, `colors`, `quickFixes`, `variables`, `formatting` (all on), and `workspaceDiagnostics` (off; checks every file of the workspace, the extension reporting changed `.ds`/`.ts`/`.js`/`.mjs`/`.cjs`/`.tsx`/`.jsx` files with `workspace/didChangeWatchedFiles`). They are sent as `features` with the other settings, in an untrusted workspace too, and only once one is not at its default: no `features` means all defaults.
- `defeatscript.inlayHints.argumentNames` (on) shows argument names as inlay hints. VSCode's own `editor.inlayHints.enabled` still decides when hints are drawn.
- Semantic colours in `.ds` files: the modifiers `unknown` (no such function) and `unsafe` (unsafe or admin tier) come with fallback scopes (`function.unknown` as `invalid.illegal`, `function.unsafe` as `invalid.deprecated`, `function.defaultLibrary` as `support.function`, `variable`, `operator`, `comment`, ...). Recolour them with `editor.semanticTokenColorCustomizations`, for example `{ "rules": { "function.unknown:defeatscript": "#ff5555", "function.unsafe:defeatscript": { "foreground": "#e5c07b", "bold": true } } }`. In TS/JS files the TypeScript extension provides the semantic tokens, so `code:` strings keep the grammar's colours.
- Discord Rich Presence, off by default: set `defeatscript.richPresence.enabled` and `defeatscript.richPresence.clientId` (the application id of an app from the Discord Developer Portal, whose name Discord shows) to show "Editing a DefeatScript file" while a `.ds` file or a TS/JS file with `code:` strings is open. The file name is sent only with `defeatscript.richPresence.showFileName`. These are user settings only (a workspace cannot turn them on); the extension talks to the Discord desktop app over its local IPC socket, and failures are only logged.
- Localised in English and Vietnamese (`package.nls*.json`, `l10n/`).

## Tests

```sh
bun test
```

## License

[LGPL-3.0-or-later](LICENSE): the GNU Lesser General Public License, version 3 or (at your option) any later version. It adds permissions to the GNU General Public License version 3, in [COPYING](COPYING).
