# Changelog

## 1.0.1

- License: GNU LGPL 3.0 or later (was LGPL 2.1). `LICENSE` holds the LGPL 3.0 and `COPYING` the GPL 3.0 it builds on.

## 1.0.0

First stable release of the DefeatScript language server and VS Code extension.

- An LSP server over stdio (any editor) checking `.ds` files and `code:` strings in JS/TS with DefeatScript's own parser and checker, built-in functions and your extensions (`defeatscript.extensions`).
- Diagnostics with codes and quick fixes (close names, missing `]`, enum values, extra arguments, unknown events, unused variables, allow unsafe functions), variable checks, event name checks.
- Completion with snippets, enum and boolean values and event names; hover for functions, flags, operators and events; signature help; go to definition (local functions, extension sources); document symbols; rename; folding; colours; semantic tokens for `.ds`; optional workspace-wide diagnostics; per-feature settings.
- VS Code: completion while typing in `code:` strings, `$c[ ]` comment toggling, a Functions sidebar with favourites and search, status bar, restart and reload commands, English and Vietnamese, optional Discord Rich Presence. Workspace extensions load only in trusted workspaces.
- The `.vsix` is attached to the GitHub release.
