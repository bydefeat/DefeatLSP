import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

// the injection's begin patterns are Oniguruma regexes, and these ones read the same in JavaScript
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
