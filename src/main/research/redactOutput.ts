import { redact } from '../activity/extract'
import { maskValues } from '../session/oneShotClaude'

const KEEP = /\b(?:[0-9a-f]{40}|[0-9a-f]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi

/**
 * 调研助手能看到、能说出的内容打码：先去掉密钥库里的实际值，再按现有规则（activity/extract.ts）去掉外形像密钥的。
 * 提交号和会话编号外形也像随机串，但它们是查问题的依据，保留。
 */
export function redactOutput(text: string, secrets: readonly string[]): string {
  const masked = maskValues(text, secrets)
  let out = ''
  let last = 0
  for (const m of masked.matchAll(KEEP)) {
    // `token=<提交号形状的值>` 仍按密钥处理
    if (/(?:token|secret|password|passwd|api[_-]?key|bearer)["']?\s*[=:]?\s*["']?$/i.test(masked.slice(Math.max(0, m.index - 24), m.index))) continue
    out += redact(masked.slice(last, m.index)) + m[0]
    last = m.index + m[0].length
  }
  return out + redact(masked.slice(last))
}
