/** 审查结果的解析与防误判（TK-556）：模型说违背不算数，原话和位置程序核对过才算。 */
import { normalizeQuote, type Evidence } from './decisionEvidence'
import type { ChangedFile } from './decisionDiff'

export interface Violation {
  /** 用户或需求文档的原话 */
  quote: string
  /** 出处（程序给的，不用模型写的） */
  origin: string
  file: string
  line: number
  explanation: string
}

export interface Checked {
  violations: Violation[]
  /** 不挡合并的意见 */
  opinions: string[]
}

/** 比这还短的引文（去掉空白后的字数）太容易撞上，不能作为打回依据。 */
const MIN_QUOTE_CHARS = 4

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** 模型回复里的 JSON（允许包在代码块或前后有说明）；格式不对抛错。 */
export function parseVerdict(text: string): { violations: Array<Record<string, unknown>>; opinions: string[] } {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('回复里没有 JSON')
  const v: unknown = JSON.parse(text.slice(start, end + 1))
  if (!isRecord(v) || !Array.isArray(v['violations']) || !Array.isArray(v['opinions'])) throw new Error('缺少 violations / opinions 数组')
  if (!v['violations'].every(isRecord)) throw new Error('violations 的元素不是对象')
  return { violations: v['violations'], opinions: v['opinions'].filter((o): o is string => typeof o === 'string' && o.trim() !== '') }
}

export function checkVerdict(raw: ReturnType<typeof parseVerdict>, evidence: Evidence, files: readonly ChangedFile[]): Checked {
  const sources = [...evidence.statements, ...evidence.docs]
  const violations: Violation[] = []
  const opinions = [...raw.opinions]
  for (const v of raw.violations) {
    const quote = str(v['quote']).trim()
    const file = str(v['file']).replace(/^\.\//, '')
    const line = Number(v['line'])
    const explanation = str(v['explanation']).trim()
    const needle = normalizeQuote(quote)
    const has = (s: { text: string }): boolean => normalizeQuote(s.text).includes(needle)
    const source = [...needle].length < MIN_QUOTE_CHARS ? undefined : (sources.find((s) => s.id === str(v['source']) && has(s)) ?? sources.find(has))
    const inChange = files.some((f) => f.path === file && f.lines.has(line))
    if (source && inChange) violations.push({ quote, origin: source.origin, file, line, explanation })
    else {
      const why = source ? '给出的文件和行不在这次改动里' : '引用的原话在用户发言和需求文档里找不到'
      opinions.push(`${explanation || '审查认为有违背'}（引文「${quote}」，位置 ${file}:${line}；${why}，只记为意见）`)
    }
  }
  return { violations, opinions }
}

/** 请求在到达 Anthropic 之前被网络环境拦下（换网络、VPN、代理切换时出现），这种 403 是网络原因，重试有用（TK-670）。 */
const NETWORK_BLOCKED = /network this request came from|blocked before it reached|check your vpn or network/i

/** claude 报错时值不值得重试：限额、过载、网络、超时重试有用；鉴权、模型、配置重试无用。 */
export function retryableError(message: string): boolean {
  if (NETWORK_BLOCKED.test(message)) return true
  return !/\b(400|401|403|404)\b|authentication|invalid[ _-]?api[ _-]?key|unauthorized|forbidden|not_found|model.{0,40}(not exist|not found|not supported)|logged in|\/login|credit balance/i.test(message)
}
