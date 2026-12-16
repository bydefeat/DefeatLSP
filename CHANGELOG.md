# Changelog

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
