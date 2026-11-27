import { gatewayText, isGatewayIp, normalizeMac, sameGateway, type GatewayInfo, type GatewayRule, type SmartProfile } from '@shared/smartProfiles'
import type { NetworkStateView } from '@shared/ipc'

/**
 * 设置页智能 Profile 卡片（TK-333）的编辑逻辑：映射表草稿（网关 IP / MAC / 静态 Profile）↔ 规则，保存前校验。
 */

export interface RuleRow {
  id: number
  ip: string
  mac: string
  profile: string
}

let seq = 0
export const newRuleRow = (r: Partial<Omit<RuleRow, 'id'>> = {}): RuleRow => ({ id: ++seq, ip: r.ip ?? '', mac: r.mac ?? '', profile: r.profile ?? '' })

export const rowsOfRules = (rules: readonly GatewayRule[]): RuleRow[] => rules.map((r) => newRuleRow({ ip: r.ip, mac: r.mac ?? '', profile: r.profile }))

/** 草稿 → 规则：空行忽略；IP / MAC 不合法、没选静态 Profile、同一网络重复时报错（错误带行号）。 */
export function rulesOfRows(rows: readonly RuleRow[], staticNames: readonly string[]): { rules: GatewayRule[] } | { error: string } {
  const rules: GatewayRule[] = []
  let n = 0
  for (const r of rows) {
    const ip = r.ip.trim()
    const macRaw = r.mac.trim()
    if (ip === '' && macRaw === '' && r.profile === '') continue
    n++
    if (!isGatewayIp(ip)) return { error: `第 ${n} 行的网关 IP 不合法` }
    const mac = macRaw === '' ? undefined : normalizeMac(macRaw)
    if (macRaw !== '' && mac === undefined) return { error: `第 ${n} 行的 MAC 不合法（形如 02:00:5e:10:00:f9，可留空表示只按 IP 匹配）` }
    if (!staticNames.includes(r.profile)) return { error: `第 ${n} 行没有选择静态 Profile` }
    if (rules.some((x) => x.ip === ip && x.mac === mac)) return { error: `第 ${n} 行与前面的映射重复（${gatewayText({ ip, ...(mac ? { mac } : {}) })}）` }
    rules.push({ ip, ...(mac ? { mac } : {}), profile: r.profile })
  }
  return { rules }
}

/** 名字校验：非空、不以 @ 开头、与静态 / 智能 Profile 都不重名（编辑已有的除外）。 */
export function smartNameError(name: string, taken: readonly string[], original: string | null): string | undefined {
  const t = name.trim()
  if (t === '') return '智能 Profile 名不能为空'
  if (t.startsWith('@')) return '名字不能以 @ 开头'
  if (t !== original && taken.includes(t)) return `已有名为 ${t} 的 Profile`
  return undefined
}

export const emptySmart = (): SmartProfile => ({ kind: 'smart', gateways: [] })

/** 卡片上的「当前网络」一行：当前网关、对应的映射与确认状态。 */
export function currentNetworkLine(name: string, def: SmartProfile, net: NetworkStateView | null, referenced: boolean): string {
  if (!referenced) return '还没有项目使用它，不检测网络'
  const gw: GatewayInfo | undefined = net?.gateway
  if (!gw) return net?.watching ? '正在识别当前网络…' : '尚未检测网络'
  const pending = net?.pending.some((p) => p.smart === name)
  const confirmed = net?.confirmed[name]
  const rule = def.gateways.find((r) => sameGateway(r, gw))
  const head = `当前网络 ${gatewayText(gw)}`
  if (pending) return `${head}：等待确认${rule ? `（映射：${rule.profile}）` : '（还没有映射）'}`
  if (confirmed) return `${head}：已确认使用 ${confirmed.staticProfile}`
  return `${head}${rule ? `：映射到 ${rule.profile}` : '：还没有映射'}`
}
