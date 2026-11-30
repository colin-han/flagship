/**
 * 主入口 `/` 的 skill 列表（TK-337，D-63）：main 进程扫描项目级 / 用户级 / .agents / 插件的 skill 与命令，renderer 弹出列表并补全。
 * 这里只放两端共用的类型与纯逻辑。
 */

export interface SkillEntry {
  /** 完整名字（不含 `/`）：项目 / 用户 skill 为 `name` 或 `dir:name`（命令子目录），插件为 `插件名:skill` */
  name: string
  description: string
  /** frontmatter 的 argument-hint（补全后用水印提示参数） */
  argumentHint?: string
  /** 来源标签：`项目` / `用户` / 插件名 */
  source: string
}

/** 光标前是否处于 `/查询` 中：`/` 须在输入框开头或某行行首，其后到光标不含空白。 */
export interface SkillTrigger {
  start: number
  query: string
}

export function skillTrigger(text: string, caret: number): SkillTrigger | null {
  const before = text.slice(0, caret)
  const m = /(^|\n)\/([^\s/]*)$/.exec(before)
  if (!m) return null
  return { start: before.length - m[2].length - 1, query: m[2] }
}

/** 模糊过滤：名字前缀匹配最前，其次名字包含，再次名字子序列 / 描述包含；各档内保持原顺序。空查询返回全部。 */
export function filterSkills(skills: readonly SkillEntry[], query: string): SkillEntry[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...skills]
  const subseq = (s: string): boolean => {
    let i = 0
    for (const ch of s) if (ch === q[i]) i++
    return i === q.length
  }
  const rank = (s: SkillEntry): number => {
    const n = s.name.toLowerCase()
    if (n.startsWith(q)) return 0
    // 插件 skill 的 `插件名:skill`：skill 部分前缀匹配也算靠前
    if (n.includes(':') && n.slice(n.indexOf(':') + 1).startsWith(q)) return 1
    if (n.includes(q)) return 2
    if (subseq(n)) return 3
    if (s.description.toLowerCase().includes(q)) return 4
    return -1
  }
  return skills
    .map((s, i) => ({ s, i, r: rank(s) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.s)
}

/** 补全：把 `/查询` 替换为 `/名字 `，光标停在空格后。 */
export function applySkill(text: string, caret: number, trigger: SkillTrigger, name: string): { text: string; caret: number } {
  const insert = `/${name} `
  return { text: text.slice(0, trigger.start) + insert + text.slice(caret), caret: trigger.start + insert.length }
}

/**
 * 水印：输入框内容正好是 `/名字 `（补全后、参数还没输入）且名字是已知 skill 时，返回该 skill 的 argument-hint（没有就用 description）。
 * 一开始输入参数（内容不再以这个空格结尾）水印即消失。
 */
export function skillWatermark(draft: string, skills: readonly SkillEntry[]): string | null {
  const m = /^\/(\S+) $/.exec(draft)
  if (!m) return null
  const s = skills.find((x) => x.name === m[1])
  if (!s) return null
  return s.argumentHint || s.description || null
}
