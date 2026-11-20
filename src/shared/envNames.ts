/** 环境变量名处理（TK-206）：所有展示 / 报错 / 日志里的用户输入都只能经 maskEnvLine，绝不原样输出可能是 token 的整行。 */

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/

export const isEnvName = (s: string): boolean => ENV_NAME_RE.test(s)

/** `KEY=value` 形式的行：KEY 合法时返回 {name, value}；否则（没有 `=` 或 KEY 不合法）返回 null。 */
export function splitEnvAssignment(line: string): { name: string; value: string } | null {
  const i = line.indexOf('=')
  if (i <= 0) return null
  const name = line.slice(0, i).trim()
  return isEnvName(name) ? { name, value: line.slice(i + 1).trim() } : null
}

/** 安全的展示文字：合法变量名原样；`KEY=value` 只显示 `KEY=***`；其余一律不显示内容。 */
export function maskEnvLine(line: string): string {
  const t = line.trim()
  if (isEnvName(t)) return t
  const a = splitEnvAssignment(t)
  if (a) return `${a.name}=***`
  return '（不合法的变量名，内容已隐藏）'
}

/**
 * 清理变量名列表：合法名保留；`KEY=value` 保留 KEY，value 非空时记入 moved（调用方决定是否写入密钥库）；其余丢弃。
 * 结果去重。不会抛出，也不会在任何返回值里携带被丢弃行的内容。
 */
export function sanitizeEnvNameList(list: readonly string[]): { names: string[]; moved: Record<string, string>; dropped: number } {
  const names: string[] = []
  const moved: Record<string, string> = {}
  let dropped = 0
  for (const raw of list) {
    const t = raw.trim()
    if (isEnvName(t)) {
      if (!names.includes(t)) names.push(t)
      continue
    }
    const a = splitEnvAssignment(t)
    if (a) {
      if (!names.includes(a.name)) names.push(a.name)
      if (a.value !== '') moved[a.name] = a.value
      dropped++
      continue
    }
    dropped++
  }
  return { names, moved, dropped }
}
