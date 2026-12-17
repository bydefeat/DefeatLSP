import { commandFoldersOf, defeatFile, MAX_BYTES } from "../../src/workspace"

export interface CodeRange {
  start: number
  end: number
}

const SPACE = /\s/
const WORD_START = /[A-Za-z_$]/
const WORD = /[A-Za-z0-9_$]/

const lineEnd = (text: string, i: number) => {
  const end = text.indexOf("\n", i)
  return end < 0 ? text.length : end
}

const blockEnd = (text: string, i: number) => {
  const end = text.indexOf("*/", i + 2)
  return end < 0 ? text.length : end + 2
}

export function stringEnd(text: string, i: number): number {
  const quote = text[i]
  for (let k = i + 1; k < text.length; k++) {
    const c = text[k]
    if (c === "\\") k++
    else if (c === quote) return k
    else if (c === "\n" && quote !== "`") return k
  }
  return text.length
}

const skipTrivia = (text: string, i: number) => {
  while (i < text.length) {
    if (SPACE.test(text[i] as string)) i++
    else if (text.startsWith("//", i)) i = lineEnd(text, i)
    else if (text.startsWith("/*", i)) i = blockEnd(text, i)
    else break
  }
  return i
}

export function codeRanges(text: string): CodeRange[] {
  const out: CodeRange[] = []
  let prev = ";"
  const atKey = (end: number) => {
    if (prev !== "{" && prev !== ",") return
    let j = skipTrivia(text, end)
    if (text[j] !== ":") return
    j = skipTrivia(text, j + 1)
    const quote = text[j]
    if (quote !== '"' && quote !== "'" && quote !== "`") return
    const close = stringEnd(text, j)
    if (quote === "`" && text.slice(j, close).includes("${")) return
    out.push({ start: j + 1, end: close })
  }
  let i = 0
  while (i < text.length) {
    const c = text[i] as string
    if (SPACE.test(c)) i++
    else if (text.startsWith("//", i)) i = lineEnd(text, i)
    else if (text.startsWith("/*", i)) i = blockEnd(text, i)
    else if (c === '"' || c === "'" || c === "`") {
      const end = stringEnd(text, i)
      if (c !== "`" && end - i === 5 && text.startsWith("code", i + 1)) atKey(end + 1)
      prev = "value"
      i = end + 1
    } else if (WORD_START.test(c)) {
      let end = i + 1
      while (end < text.length && WORD.test(text[end] as string)) end++
      if (end - i === 4 && text.startsWith("code", i)) atKey(end)
      prev = "value"
      i = end
    } else {
      prev = c
      i++
    }
  }
  return out
}

export const scriptRanges = (
  text: string,
  path: string | undefined,
  folders: readonly string[],
  commandFolders: unknown,
): CodeRange[] =>
  text.length <= MAX_BYTES && defeatFile(path, text, folders, commandFoldersOf(commandFolders)) ? codeRanges(text) : []

export const rangeAt = (ranges: CodeRange[], offset: number) => ranges.find((r) => offset >= r.start && offset <= r.end)

export interface Edit {
  start: number
  end: number
  text: string
}

export function isComment(s: string): boolean {
  if (!s.startsWith("$c[") || !s.endsWith("]")) return false
  let depth = 0
  for (let i = 2; i < s.length; i++) {
    const c = s[i]
    if (c === "\\") i++
    else if (c === "[") depth++
    else if (c === "]" && --depth === 0) return i === s.length - 1
  }
  return false
}

const uncomment = (s: string) => {
  let inner = s.slice(3, -1)
  if (inner.startsWith(" ")) inner = inner.slice(1)
  if (inner.endsWith(" ")) inner = inner.slice(0, -1)
  return inner
}

export function toggleComment(text: string, ranges: CodeRange[], selections: { start: number; end: number }[]): Edit[] {
  const spans = new Map<number, [number, number]>()
  const add = (r: CodeRange, a: number, b: number) => {
    a = Math.max(a, r.start)
    b = Math.min(b, r.end)
    while (a < b && SPACE.test(text[a] as string)) a++
    while (b > a && SPACE.test(text[b - 1] as string)) b--
    if (a < b) spans.set(a, [a, b])
  }
  const lineStart = (i: number) => text.lastIndexOf("\n", i - 1) + 1
  for (const sel of selections) {
    const r = rangeAt(ranges, sel.start)
    if (!r) continue
    const first = lineStart(sel.start)
    if (sel.start === sel.end) add(r, first, lineEnd(text, sel.start))
    else if (!text.slice(sel.start, sel.end).includes("\n")) add(r, sel.start, sel.end)
    else for (let a = first; a < Math.min(sel.end, r.end); a = lineEnd(text, a) + 1) add(r, a, lineEnd(text, a))
  }
  const parts = [...spans.values()].sort((x, y) => x[0] - y[0])
  const kept: [number, number][] = []
  for (const p of parts) if (!kept.length || p[0] >= (kept.at(-1) as [number, number])[1]) kept.push(p)
  const unwrap = kept.length > 0 && kept.every(([a, b]) => isComment(text.slice(a, b)))
  return kept.map(([a, b]) => {
    const s = text.slice(a, b)
    return { start: a, end: b, text: unwrap ? uncomment(s) : `$c[ ${s} ]` }
  })
}
