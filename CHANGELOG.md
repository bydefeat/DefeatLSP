# Changelog

## 1.3.2

- Built with DefeatScript 1.8.0: completion, hover, signatures and checks know `$addCollapsible`, `$addCollapsibleItem`, `$addOverflowMenu`, `$addMenuGroup`, `$addMenuItem`, `$isMenuItem`, `$addColorPicker` and the size argument of `$addThumbnail`.

## 1.3.1

- Built with DefeatScript 1.7.1.
- References, highlights and rename of command names match the command type as well as the name, like `$commandInfo[type;name]` at runtime: a `messageCreate` and an `interactionCreate` command named `ping` are no longer renamed together. Commands without `type:` and `.ds` command files are `messageCreate`; a `$commandInfo` whose type is not plain text matches every type and blocks rename.
- Workspace symbols keep each file's commands until its modification time or size changes, so repeated queries no longer read and parse the whole workspace. Watched-file, command folder and workspace folder changes drop the cache.

## 1.3.0

- Built with DefeatScript 1.7.0: knows `$searchMessages` and `$searchMessagesCount`.
- References and document highlights: variables and local functions within their code region, stored variables (`$setGlobalVar`, `$getUserVar`, `$deleteGuildVar`, ... per scope) and command names (`name:`, `$commandInfo`, `.ds` command files) across open files and the workspace.
- Rename covers stored variables and command names across the workspace; refused when a use is escaped in a string or the command is a `.ds` file.
- Workspace symbols: the commands of every `.ds` command file and TS/JS `code:` object.
- Formatting and range formatting: indents conditions and `$c[...]` comments by nesting and trims their trailing spaces, using the editor's tab size. Whitespace that reaches the output (text, branches, quoted operands, escaped characters) is never changed; formatting twice changes nothing. Setting `defeatscript.features.formatting` (default `true`).

## 1.2.1

- Built with DefeatScript 1.6.0: completion, hover, signatures and checks know `$t`, `$bulkBan`, onboarding, welcome screen, SKU and test entitlement functions. 1.2.0 was built with DefeatScript 1.5.3.

## 1.2.0

- Inlay hints (`textDocument/inlayHint`): the parameter name before each argument of a call to a function with more than one argument, such as `$sendMessage[id: 123;content: hi]`. Names come from the parameters of the function's `run`. An argument that is empty or already reads as its name gets none. Setting `defeatscript.inlayHints.argumentNames` (default `true`), in VS Code and as `inlayHints.argumentNames` for other editors.
- The server is published to npm as `@bydefeat/defeat.lsp`, with the command `defeat-lsp` (LSP over stdio; `--stdio` is accepted). `npx -y @bydefeat/defeat.lsp --stdio` runs it without installing. Needs Node.js 22.13 or later.
- VS Code extension: Marketplace keywords, homepage, issue link, banner and the Linters category. The release also publishes to Open VSX once a token is set up.

## 1.1.1

- Open files over 1 MB, `.ds` included, are left alone like files of the workspace scan. Checking a huge file could block the server for minutes and use gigabytes.
- Parsed code is cached up to about 1 MB of source, not 32 whole versions: editing a 200 KB `.ds` file no longer holds hundreds of MB.
- An `import` followed by a long run of spaces no longer makes the import check slow (quadratic regex), and signature help no longer slows down quadratically on long runs of backslashes.
- The local re-export check reads only JS/TS modules up to 1 MB that are regular files, so `import "../../huge.bin"` or a device file can no longer hang or exhaust the server.
- Deleting a file, or opening one, matches the editor's own spelling of its URI (VS Code writes `c%3A`, `%40`, ...): disk diagnostics of a deleted file are cleared, and turning workspace diagnostics off no longer clears an open file's diagnostics.
- The server watches source files from `initialized` on, not only with workspace diagnostics; the VS Code extension no longer adds its own watcher, which missed `.mts` and `.cts`. When a local module changes, open JS/TS files are checked again, so a file whose re-export starts or stops importing DefeatScript updates without an edit.
- VS Code: the `$c[ ]` toggle (Shift+Alt+A), the `defeatscript.inCode` context and Rich Presence apply only to JS/TS files that use DefeatScript, by the same rule as the server, not to every `code:` key.
- Rich Presence drops the Discord connection on a frame with a negative or huge length instead of looping forever.
- Activation events that VS Code generates itself (`onCommand`, `onView`, `onLanguage:defeatscript`) are no longer listed.

## 1.1.0

- JS/TS files are only checked when they import `@bydefeat/defeatscript` (or a local module that does) or sit in a folder of the new setting `defeatscript.commandFolders` (default `["commands"]`). Other projects' `{ type, code }` objects are no longer reported as unknown events, outlined, coloured or hovered.
- The VS Code extension also starts in workspaces with `.ds` files or `@bydefeat/defeatscript` installed; on a JS/TS file it still starts, and the server leaves files that do not use DefeatScript alone.
- Reload Extensions refreshes the Functions view.
- Variable checks look at one code region at a time, so a `$let` in one command no longer hides a missing one in another. `$env` reads and `$get` inside an extension function's code argument are no longer reported as never set.
- Completion in `code:` strings escapes quotes and backslashes, and enum choices in snippets escape `,`, `|` and `\`.
- Extensions resolve from every workspace folder, not only the first. A watched file in a sibling folder whose name starts like a workspace folder's is no longer checked.
- A root URI that is not a valid file path no longer fails `initialize`.
- Highlighting and signature help accept the flags only as `$!#`, like the parser (`$#!` is not a call).
- Workspace diagnostics log a warning when they stop at 2000 files.
- Diagnostic codes come from the error's own `code` when DefeatScript provides one.

## 1.0.1

- License: GNU LGPL 3.0 or later (was LGPL 2.1). `LICENSE` holds the LGPL 3.0 and `COPYING` the GPL 3.0 it builds on.

## 1.0.0

First stable release of the DefeatScript language server and VS Code extension.

- An LSP server over stdio (any editor) checking `.ds` files and `code:` strings in JS/TS with DefeatScript's own parser and checker, built-in functions and your extensions (`defeatscript.extensions`).
- Diagnostics with codes and quick fixes (close names, missing `]`, enum values, extra arguments, unknown events, unused variables, allow unsafe functions), variable checks, event name checks.
- Completion with snippets, enum and boolean values and event names; hover for functions, flags, operators and events; signature help; go to definition (local functions, extension sources); document symbols; rename; folding; colours; semantic tokens for `.ds`; optional workspace-wide diagnostics; per-feature settings.
- VS Code: completion while typing in `code:` strings, `$c[ ]` comment toggling, a Functions sidebar with favourites and search, status bar, restart and reload commands, English and Vietnamese, optional Discord Rich Presence. Workspace extensions load only in trusted workspaces.
- The `.vsix` is attached to the GitHub release.
