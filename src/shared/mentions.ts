/** 角色名字符集：小写字母、数字、连字符。 */
const MENTION_RE = /(^|\s)@([a-z][a-z0-9-]*)/g

/**
 * 解析文本中的 `@<角色名>`：`@` 须在行首或空白之后（`a@b` 这类邮箱样式不算）；
 * 只认 sessionNames（角色 → 会话名）里存在的角色；按出现顺序去重，返回会话名。
 */
export function parseMentions(text: string, sessionNames: Readonly<Record<string, string>>): string[] {
  const out: string[] = []
  for (const m of text.matchAll(MENTION_RE)) {
    const name = Object.hasOwn(sessionNames, m[2]) ? sessionNames[m[2]] : undefined
    if (name !== undefined && !out.includes(name)) out.push(name)
  }
  return out
}
