import { chmod, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeFileAtomic } from '../store/atomicFile'

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/

/** 在 dotenv 文本里更新 / 追加变量：保留其余行（含注释与顺序）；已有同名行就地替换，导出前缀 `export` 保留。 */
export function applyEnvLocal(text: string, entries: Record<string, string>): string {
  for (const [k, v] of Object.entries(entries)) {
    if (!KEY_RE.test(k)) throw new Error(`变量名 ${k} 不合法`)
    if (/[\r\n]/.test(v)) throw new Error(`${k} 的值不能包含换行`)
  }
  const pending = new Map(Object.entries(entries))
  const lines = text === '' ? [] : text.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const next = lines.map((line) => {
    const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)
    if (!m || !pending.has(m[2])) return line
    const v = pending.get(m[2]) as string
    pending.delete(m[2])
    return `${m[1]}${m[2]}=${quote(v)}`
  })
  for (const [k, v] of pending) next.push(`${k}=${quote(v)}`)
  return `${next.join('\n')}\n`
}

/** 含空白或 # 的值加双引号（parseEnvLocal 只去掉两端引号，不做转义，所以值里不能再有双引号）。 */
const quote = (v: string): string => {
  if (!/[\s#]/.test(v)) return v
  if (v.includes('"')) throw new Error('值里含空白或 # 时不能同时包含双引号')
  return `"${v}"`
}

/** 写入 .env.local（只含 token 类变量，权限 0600）；不存在则创建。 */
export async function writeEnvLocal(path: string, entries: Record<string, string>): Promise<void> {
  let text = ''
  try {
    text = await readFile(path, 'utf8')
  } catch {
    /* 不存在：新建 */
  }
  await mkdir(dirname(path), { recursive: true })
  await writeFileAtomic(path, applyEnvLocal(text, entries), { mode: 0o600 })
  await chmod(path, 0o600).catch(() => undefined)
}
