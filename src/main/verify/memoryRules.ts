/** app 在验证 agent 的 memory 里只维护自己的一节；其余内容，和这一节里不是 app 写的行，都不动。 */

export const RULES_HEADING = '## 从漏选总结的规律（app 维护）'
export const MAX_RULES = 30
export const RULE_MAX_CHARS = 200
const RULES_NOTE = '每条由一次漏选得来。想改就直接改：改过的、你自己加的，app 不会动。'

/** 按这一节切开；没有这一节时 body 是 undefined。 */
function split(content: string): { before: string[]; body: string[] | undefined; after: string[] } {
  const lines = content.split('\n')
  const at = lines.findIndex((l) => l.trim() === RULES_HEADING)
  if (at < 0) return { before: lines, body: undefined, after: [] }
  const next = lines.findIndex((l, i) => i > at && /^#{1,2} /.test(l))
  const end = next < 0 ? lines.length : next
  return { before: lines.slice(0, at), body: lines.slice(at + 1, end), after: lines.slice(end) }
}

const ruleOf = (line: string): string | undefined => /^- (.+)$/.exec(line.trimEnd())?.[1]

/** 这一节里的全部规律（含用户写的）。 */
export const rulesIn = (content: string): string[] => (split(content).body ?? []).flatMap((l) => ruleOf(l) ?? [])

/** 去掉 remove、加上 add；没有这一节就加在最后。已经有的不重复加。 */
export function editRules(content: string, add: readonly string[], remove: readonly string[]): string {
  const { before, body, after } = split(content)
  const kept = (body ?? ['', RULES_NOTE, '']).filter((l) => {
    const r = ruleOf(l)
    return r === undefined || !remove.includes(r)
  })
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop()
  const have = new Set(kept.flatMap((l) => ruleOf(l) ?? []))
  const fresh = add.filter((r) => !have.has(r))
  const list = kept.some((l) => ruleOf(l) !== undefined) ? [] : ['']
  const head = before.join('\n').trimEnd()
  // 规律都没了，说明也还是 app 写的那句：整节去掉
  const empty = fresh.length === 0 && kept.every((l) => l.trim() === '' || l === RULES_NOTE)
  const section = empty ? [] : [RULES_HEADING, ...kept, ...(fresh.length > 0 ? [...list, ...fresh.map((r) => `- ${r}`)] : [])]
  const out = [head, section.join('\n'), after.join('\n').trim()].filter((x) => x !== '').join('\n\n')
  return out === '' ? '' : `${out}\n`
}
