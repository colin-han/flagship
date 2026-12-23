/**
 * 「正在做什么」的素材提取（TK-540 / D-118）：只从会话记录末尾取主线里**会话自己说的话**与每次工具操作的**说明 / 文件名**。
 * 用户输入、命令原文、命令输出、文件内容一概不取；外形像密钥的内容打码。
 */

export const MAX_ENTRIES = 25
const SAY_LIMIT = 300
const TOOL_LIMIT = 120

export interface Activity {
  /** 按时间先后的活动行 */
  lines: string[]
  /** 最新一条活动的标识（时间戳 + 内容）：没变 = 没有新活动 */
  marker: string
}

/** 这些工具的 `description` 是「这次操作在做什么」的简短说明；其他工具的 description 可能是正文内容，不取。 */
const DESCRIBED_TOOLS: ReadonlySet<string> = new Set(['Bash', 'Agent', 'Task', 'Monitor'])
const FILE_KEYS = ['file_path', 'notebook_path', 'path'] as const

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs])[_-][A-Za-z0-9_-]{8,}/g,
  /\bAKIA[0-9A-Z]{12,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b[A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key)[A-Za-z0-9_]*\s*[=:]\s*\S+/gi,
  // 长的随机串（含数字与字母）
  /\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+_-]{32,}={0,2}/g
]

export const redact = (text: string): string => SECRET_PATTERNS.reduce((s, re) => s.replace(re, '***'), text)

/** 去掉代码块（可能是文件内容 / 命令输出的引用），压成一行，打码后截断。 */
const clip = (text: string, limit: number): string => {
  const flat = redact(text.replace(/```[\s\S]*?(?:```|$)/g, ' ')).replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

function toolLine(name: string, input: unknown): string {
  const i = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
  let detail = ''
  if (DESCRIBED_TOOLS.has(name) && typeof i['description'] === 'string') detail = i['description']
  else {
    for (const k of FILE_KEYS) {
      const v = i[k]
      if (typeof v === 'string' && v !== '') {
        detail = v.split('/').filter((x) => x !== '').at(-1) ?? ''
        break
      }
    }
  }
  return clip(detail ? `工具 ${name}：${detail}` : `工具 ${name}`, TOOL_LIMIT)
}

/** 从 transcript 末尾文本取最近的主线活动；没有返回 undefined。 */
export function extractActivity(tail: string): Activity | undefined {
  const lines: string[] = []
  let marker = ''
  const rows = tail.split('\n')
  for (let n = rows.length - 1; n >= 0 && lines.length < MAX_ENTRIES; n--) {
    const row = rows[n].trim()
    if (row === '' || !row.includes('"assistant"')) continue
    let e: unknown
    try {
      e = JSON.parse(row)
    } catch {
      continue // 截断的行
    }
    if (typeof e !== 'object' || e === null) continue
    const rec = e as { type?: unknown; isSidechain?: unknown; isApiErrorMessage?: unknown; timestamp?: unknown; uuid?: unknown; message?: { model?: unknown; content?: unknown } }
    if (rec.type !== 'assistant' || rec.isSidechain === true || rec.isApiErrorMessage === true || rec.message?.model === '<synthetic>') continue
    const content = rec.message?.content
    if (!Array.isArray(content)) continue
    const own: string[] = []
    for (const block of content as Array<Record<string, unknown>>) {
      if (block?.['type'] === 'text' && typeof block['text'] === 'string') {
        const t = clip(block['text'], SAY_LIMIT)
        if (t) own.push(`说：${t}`)
      } else if (block?.['type'] === 'tool_use' && typeof block['name'] === 'string') own.push(toolLine(block['name'], block['input']))
    }
    if (own.length === 0) continue
    if (marker === '') marker = `${typeof rec.timestamp === 'string' ? rec.timestamp : ''}|${typeof rec.uuid === 'string' ? rec.uuid : own.join('|')}`
    lines.unshift(...own)
  }
  return lines.length === 0 ? undefined : { lines: lines.slice(-MAX_ENTRIES), marker }
}
