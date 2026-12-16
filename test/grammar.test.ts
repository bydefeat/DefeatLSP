import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const grammar = JSON.parse(
  readFileSync(new URL("../vscode/syntaxes/injection.tmLanguage.json", import.meta.url), "utf8"),
)
const begins = Object.values(grammar.repository as Record<string, { begin: string }>).map((r) => new RegExp(r.begin))
const embeds = (line: string) => begins.some((r) => r.test(line))

const BT = "`"
const embedded = ['{ code: "$a"', '{ "code": "$a"', `{ 'code': ${BT}$a${BT}`, `{ code : ${BT}$a${BT}`, `{ "code":'$a'`]
const plain = ['{ mycode: "$a"', '{ "barcode": "$a"', "{ 'code2': '$a'"]

test("the highlighting grammar embeds code under quoted and unquoted keys", () => {
  for (const line of embedded) expect([line, embeds(line)]).toEqual([line, true])
  for (const line of plain) expect([line, embeds(line)]).toEqual([line, false])
})

type Rule = { begin?: string; end?: string; include?: string; patterns?: Rule[] }
const base = JSON.parse(
  readFileSync(new URL("../vscode/syntaxes/defeatscript.tmLanguage.json", import.meta.url), "utf8"),
) as { patterns: Rule[]; repository: Record<string, Rule> }
const injection = grammar as { repository: Record<string, Rule> }

function regionsIn(rule: Rule, own: Record<string, Rule>, seen = new Set<Rule>()): Rule[] {
  if (seen.has(rule)) return []
  seen.add(rule)
  const out: Rule[] = rule.begin !== undefined && rule.end !== undefined ? [rule] : []
  for (const p of rule.patterns ?? []) {
    const inc = p.include
    if (inc === undefined) out.push(...regionsIn(p, own, seen))
    else if (inc.startsWith("#")) out.push(...regionsIn(own[inc.slice(1)] as Rule, own, seen))
    else if (inc === "source.defeatscript") out.push(...regionsIn({ patterns: base.patterns }, base.repository, seen))
    else if (inc.startsWith("source.defeatscript#"))
      out.push(...regionsIn(base.repository[inc.slice("source.defeatscript#".length)] as Rule, base.repository, seen))
  }
  return out
}

test("an unclosed $c[ or [ in a code string ends at the string's closing quote", () => {
  for (const [name, quote] of [
    ["double", '"'],
    ["single", "'"],
    ["template", BT],
  ] as const) {
    const embedding = injection.repository[name] as Rule
    for (const r of regionsIn({ patterns: embedding.patterns }, injection.repository)) {
      if (r === embedding) continue
      expect([name, r.begin, new RegExp(r.end as string).exec(quote)?.index]).toEqual([name, r.begin, 0])
    }
  }
  expect(base.repository.comment?.end).toBe("\\]")
  const rest = (base.repository.code?.patterns ?? []).map((p) => p.include).filter((x) => x !== "#comment")
  for (const name of ["double", "single", "template"])
    expect(injection.repository[name]?.patterns?.slice(1).map((p) => p.include)).toEqual(
      rest.map((x) => `source.defeatscript${x}`),
    )
})

test("the call pattern takes the flags in the parser's order, $! then $#", () => {
  const call = new RegExp(`^(?:${(base.repository.call as { match: string }).match})$`)
  for (const name of ["$a", "$!a", "$#a", "$!#a"]) expect([name, call.test(name)]).toEqual([name, true])
  for (const name of ["$#!a", "$!!a", "$##a"]) expect([name, call.test(name)]).toEqual([name, false])
})

const manifest = JSON.parse(readFileSync(new URL("../vscode/package.json", import.meta.url), "utf8"))

test("the extension activates for DefeatScript workspaces and JS/TS files, which the server filters", () => {
  const events: string[] = manifest.activationEvents
  expect(events).toContain("onLanguage:typescript")
  expect(events).toContain("onLanguage:javascript")
  expect(events).toContain("workspaceContains:**/*.ds")
  expect(events).toContain("workspaceContains:node_modules/@bydefeat/defeatscript/package.json")
  const defaults = manifest.contributes.configurationDefaults
  expect(Object.keys(defaults).filter((k) => k.includes("script]"))).toEqual([
    "[typescript][javascript][typescriptreact][javascriptreact]",
    "[defeatscript]",
  ])
  expect(manifest.contributes.configuration.properties["defeatscript.commandFolders"].default).toEqual(["commands"])
})
