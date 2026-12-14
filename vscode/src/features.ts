/** The language features that can be turned off, with their defaults (settings `defeatscript.features.*`). */
export const FEATURES = {
  diagnostics: true,
  completion: true,
  hover: true,
  signatureHelp: true,
  folding: true,
  semanticTokens: true,
  colors: true,
  quickFixes: true,
  variables: true,
  workspaceDiagnostics: false,
} as const

export type Features = { -readonly [K in keyof typeof FEATURES]: boolean }

/**
 * The feature toggles from a settings getter (`features.<name>`), anything not a boolean being the default.
 * All of them when one is not at its default, else undefined: the server takes no `features` as all defaults.
 */
export function features(get: (key: string) => unknown): Features | undefined {
  const out = {} as Features
  let changed = false
  for (const [name, fallback] of Object.entries(FEATURES) as [keyof Features, boolean][]) {
    const value = get(`features.${name}`)
    out[name] = typeof value === "boolean" ? value : fallback
    if (out[name] !== fallback) changed = true
  }
  return changed ? out : undefined
}
