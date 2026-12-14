/** A function as the server's `defeatscript/functions` request describes it. */
export interface FunctionArg {
  kind: string
  name?: string
  optional?: boolean
  rest?: boolean
  values?: string[]
}

export interface FunctionInfo {
  name: string
  description?: string
  module: string
  tier?: string
  args: FunctionArg[]
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null
const str = (v: unknown) => (typeof v === "string" ? v : undefined)

/** The functions of a `defeatscript/functions` response; undefined when it is not a list. Bad entries are left out. */
export function parseFunctions(raw: unknown): FunctionInfo[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw.flatMap((f): FunctionInfo[] => {
    if (!isObject(f) || !str(f.name)) return []
    const args = (Array.isArray(f.args) ? f.args : []).filter(isObject).map(
      (a): FunctionArg => ({
        kind: str(a.kind) ?? "unknown",
        name: str(a.name),
        optional: a.optional === true,
        rest: a.rest === true,
        values: Array.isArray(a.values) ? a.values.filter((v): v is string => typeof v === "string") : undefined,
      }),
    )
    return [
      {
        name: str(f.name) as string,
        description: str(f.description),
        module: str(f.module) ?? "unknown",
        tier: str(f.tier),
        args,
      },
    ]
  })
}

const argLabel = (a: FunctionArg) =>
  `${a.rest ? "..." : ""}${a.kind === "enum" && a.values ? a.values.join("|") : a.kind}${a.optional ? "?" : ""}`

/** `$name[kind;kind?;...kind]`, as the server's hover and signature help write it. */
export const signature = (fn: FunctionInfo) =>
  fn.args.length ? `${fn.name}[${fn.args.map(argLabel).join(";")}]` : fn.name

type Translate = (message: string, ...args: (string | number)[]) => string
const plain: Translate = (message, ...args) => message.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]))

/** The documentation page of a function. */
export function functionMarkdown(fn: FunctionInfo, t: Translate = plain): string {
  const lines = [`# ${fn.name}`, "", "```defeatscript", signature(fn), "```", ""]
  if (fn.description) lines.push(fn.description, "")
  lines.push(`${t("Tier: {0}", fn.tier ?? "safe")} · ${t("Module: {0}", fn.module)}`, "")
  if (fn.args.length) {
    lines.push(`## ${t("Arguments")}`, "")
    fn.args.forEach((a, i) => {
      const notes = [a.optional && t("optional"), a.rest && t("repeatable")].filter(Boolean)
      let line = `${i + 1}. ${a.name ? `**${a.name}** ` : ""}\`${a.kind}\``
      if (notes.length) line += ` (${notes.join(", ")})`
      if (a.values?.length) line += `: ${a.values.map((v) => `\`${v}\``).join(", ")}`
      lines.push(line)
    })
    lines.push("")
  }
  return lines.join("\n")
}

/** The functions by module, modules and functions sorted by name. */
export function byModule(fns: FunctionInfo[]): [string, FunctionInfo[]][] {
  const groups = new Map<string, FunctionInfo[]>()
  for (const fn of fns) {
    const list = groups.get(fn.module)
    if (list) list.push(fn)
    else groups.set(fn.module, [fn])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([module, list]) => [module, list.sort((a, b) => a.name.localeCompare(b.name))])
}
