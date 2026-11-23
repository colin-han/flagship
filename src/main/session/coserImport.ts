import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CoserProfileInfo } from '../../shared/ipc/thirdParty'
import type { CustomModelProvider } from '../../shared/types'
import { SECRET_LIKE_RE } from './modelProvider'

/** coser 的 profile 目录（TK-189）：~/.config/coser/profiles/*.toml */
export const coserProfilesDir = (home: string = homedir()): string => join(home, '.config', 'coser', 'profiles')

/** 一个 toml 值：字符串（基本 / 字面）或裸值；其余形态（数组、内联表）忽略。 */
function parseValue(raw: string): string | undefined {
  const v = raw.trim()
  if (v.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"/.exec(v)
    return m ? m[1].replace(/\\(["\\])/g, '$1').replace(/\\n/g, '\n').replace(/\\t/g, '\t') : undefined
  }
  if (v.startsWith("'")) {
    const m = /^'([^']*)'/.exec(v)
    return m ? m[1] : undefined
  }
  const bare = v.replace(/\s+#.*$/, '').trim()
  return bare === '' || /^[[{]/.test(bare) ? undefined : bare
}

/**
 * 只解析 coser profile 用得到的 toml 子集：`[section]` 与 `key = value`（字符串 / 数字 / 布尔），`#` 注释。
 * 返回 section → key → 字符串值；`[env]` 之外的段（如 `[balance]`）也保留，导入时只取 env。
 */
export function parseCoserToml(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {}
  let section = ''
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (t === '' || t.startsWith('#')) continue
    const sec = /^\[([A-Za-z0-9_.-]+)\]$/.exec(t)
    if (sec) {
      section = sec[1]
      out[section] ??= {}
      continue
    }
    const kv = /^([A-Za-z_][A-Za-z0-9_.-]*|"[^"]+")\s*=\s*(.*)$/.exec(t)
    if (!kv) continue
    const value = parseValue(kv[2])
    if (value === undefined) continue
    ;(out[section] ??= {})[kv[1].replace(/^"|"$/g, '')] = value
  }
  return out
}

export interface CoserImport {
  /** 可直接存进 settings.json 的 profile（不含任何密钥值） */
  profile: CustomModelProvider
  /** 密钥变量 → 值：只能写进加密密钥库，不得进 settings、日志、界面 */
  secrets: Record<string, string>
}

/** 把 `[env]` 拆成非敏感设置与密钥：名字像密钥（TOKEN / KEY / SECRET …）的值进 secrets，profile 里只登记键名。 */
export function splitCoserEnv(env: Record<string, string>): CoserImport {
  const set: Record<string, string> = {}
  const secrets: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (SECRET_LIKE_RE.test(k)) secrets[k] = v
    else set[k] = v
  }
  return { profile: { set, clear: [], secretKeys: Object.keys(secrets) }, secrets }
}

const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/

export async function listCoserProfiles(dir: string = coserProfilesDir()): Promise<CoserProfileInfo[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const out: CoserProfileInfo[] = []
  for (const n of names.filter((x) => x.endsWith('.toml')).sort()) {
    const file = n.slice(0, -5)
    if (!FILE_RE.test(file)) continue
    try {
      const env = parseCoserToml(await readFile(join(dir, n), 'utf8')).env ?? {}
      const { profile } = splitCoserEnv(env)
      out.push({ file, ...(env.ANTHROPIC_BASE_URL ? { baseUrl: env.ANTHROPIC_BASE_URL } : {}), secretKeys: profile.secretKeys, envKeys: Object.keys(env).sort() })
    } catch {
      /* 读不了 / 格式不对的文件跳过 */
    }
  }
  return out
}

/** 读取并拆分一个 coser profile；file 只允许普通文件名（防路径穿越）。 */
export async function readCoserProfile(file: string, dir: string = coserProfilesDir()): Promise<CoserImport> {
  if (!FILE_RE.test(file)) throw new Error(`coser profile 名不合法：${file}`)
  let text: string
  try {
    text = await readFile(join(dir, `${file}.toml`), 'utf8')
  } catch {
    throw new Error(`找不到 coser profile：${file}.toml`)
  }
  const env = parseCoserToml(text).env
  if (!env || Object.keys(env).length === 0) throw new Error(`${file}.toml 里没有 [env] 段`)
  return splitCoserEnv(env)
}
