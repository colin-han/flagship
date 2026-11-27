/**
 * 智能 Profile（TK-333，docs/requirements/model-profiles.md「智能 Profile」）：不直接存 6 个槽位，而是存「网关 → 静态 Profile」的映射，
 * 按当前网络（默认网关）选用对应的静态 Profile。主进程、渲染进程共用的纯类型与匹配逻辑。
 *
 * 网关识别（D-62 选 A）：IP + MAC；任一方拿不到 MAC 时只按 IP 匹配。
 */

/** 一个网关的标识：IP 必有；MAC 取自 ARP 缓存，拿不到时缺省。 */
export interface GatewayId {
  ip: string
  /** 小写、两位一组、冒号分隔（如 02:00:5e:10:00:f9） */
  mac?: string
}

/** 当前网络（检测结果）：网关标识 + 网卡名。 */
export interface GatewayInfo extends GatewayId {
  /** 默认路由的网卡（如 en0、utun4） */
  interface?: string
}

/** 智能 Profile 的一条映射：某个网关 → 静态 Profile 名。 */
export interface GatewayRule extends GatewayId {
  profile: string
}

export interface SmartProfile {
  kind: 'smart'
  gateways: GatewayRule[]
  /** 保留字段：没有映射时默认使用的静态 Profile（本期界面不暴露） */
  fallback?: string
}

/** 智能 Profile 名 → 定义；settings.json 的 `smartProfiles`。名字与静态 Profile（modelProfiles）共用一个命名空间。 */
export type SmartProfiles = Record<string, SmartProfile>

/** 某个智能 Profile 的「当前已确认」状态（持久化在数据目录 smart-profiles-state.json）。 */
export interface SmartConfirmation {
  gateway: GatewayId
  staticProfile: string
  confirmedAt: string
}

/** 解析用的智能 Profile 上下文：定义 + 当前已确认的选择（智能 Profile 名 → 静态 Profile 名；未确认的不在其中）。 */
export interface SmartResolution {
  profiles: SmartProfiles
  confirmed: Readonly<Record<string, string>>
}

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/
const IPV6_RE = /^[0-9a-fA-F:]+(%[\w.]+)?$/

export const isGatewayIp = (ip: string): boolean => IPV4_RE.test(ip) || (ip.includes(':') && IPV6_RE.test(ip))

/** MAC 规范化：macOS 的 arp 会省略前导 0（如 0:1a:2b:3:4:5），统一成两位小写；不合法返回 undefined。 */
export function normalizeMac(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const parts = raw.trim().toLowerCase().split(/[:-]/)
  if (parts.length !== 6 || parts.some((p) => !/^[0-9a-f]{1,2}$/.test(p))) return undefined
  const mac = parts.map((p) => p.padStart(2, '0')).join(':')
  return mac === '00:00:00:00:00:00' || mac === 'ff:ff:ff:ff:ff:ff' ? undefined : mac
}

/** 是否同一个网络：IP 相同，且双方都有 MAC 时 MAC 也相同（任一方拿不到 MAC 时只比 IP）。 */
export function sameGateway(a: GatewayId, b: GatewayId): boolean {
  if (a.ip !== b.ip) return false
  return a.mac === undefined || b.mac === undefined || a.mac === b.mac
}

/**
 * 在映射表里找当前网关对应的规则：精确匹配优先（同 IP 且 MAC 相同；当前没取到 MAC 时是同 IP 的「只有 IP」规则），
 * 其次是只能按 IP 匹配的（某一方没有 MAC）。
 */
export function findGatewayRule(rules: readonly GatewayRule[], gw: GatewayId): GatewayRule | undefined {
  return rules.find((r) => r.ip === gw.ip && r.mac === gw.mac) ?? rules.find((r) => sameGateway(r, gw))
}

/**
 * 写入（新增或覆盖）一条映射，新规则带上当前取到的 MAC：
 * - 取到 MAC：替换同 IP 同 MAC 的规则，以及同 IP 的「只有 IP」规则（升级为 IP + MAC）；
 * - 没取到 MAC：只替换同 IP 的「只有 IP」规则（不动带 MAC 的规则，它们可能是另一个同 IP 的网络）。
 */
export function upsertGatewayRule(rules: readonly GatewayRule[], gw: GatewayId, profile: string): GatewayRule[] {
  const rule: GatewayRule = { ip: gw.ip, ...(gw.mac ? { mac: gw.mac } : {}), profile }
  const keep = rules.filter((r) => !(r.ip === gw.ip && (gw.mac === undefined ? r.mac === undefined : r.mac === undefined || r.mac === gw.mac)))
  return [...keep, rule]
}

/** 界面 / 时间线里的网关文字：`192.168.1.1（MAC 02:00:…，en0）`，没有 MAC 时注明。 */
export function gatewayText(g: GatewayInfo | GatewayId): string {
  const extra = [g.mac ? `MAC ${g.mac}` : '未取到 MAC', 'interface' in g && g.interface ? g.interface : undefined].filter(Boolean)
  return `${g.ip}（${extra.join('，')}）`
}

/**
 * 校验并规范化 smartProfiles（settings.json 加载与保存共用）：kind 必须是 smart、IP 合法、MAC 合法（可缺省）、
 * 映射目标必须是已有的静态 Profile（不能指向智能 Profile 或 @default）、同一网络不能重复映射。不合法抛出带路径的错误。
 */
export function normalizeSmartProfiles(raw: unknown, staticNames: ReadonlySet<string>, prefix = 'smartProfiles'): SmartProfiles {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${prefix} 必须是对象（智能 Profile 名 → 定义）`)
  const out: SmartProfiles = {}
  for (const [name, def] of Object.entries(raw as Record<string, unknown>)) {
    const trimmed = name.trim()
    if (trimmed === '' || trimmed.length > 100) throw new Error(`${prefix} 的名字不能为空且不超过 100 个字符`)
    if (trimmed.startsWith('@')) throw new Error(`${prefix} 的名字不能以 @ 开头（保留给「使用默认」）：${trimmed}`)
    if (staticNames.has(trimmed)) throw new Error(`${prefix}.${trimmed} 与静态 Profile 重名`)
    if (typeof def !== 'object' || def === null || Array.isArray(def)) throw new Error(`${prefix}.${trimmed} 必须是对象`)
    const rec = def as Record<string, unknown>
    if (rec['kind'] !== 'smart') throw new Error(`${prefix}.${trimmed}.kind 必须是 "smart"`)
    if (!Array.isArray(rec['gateways'])) throw new Error(`${prefix}.${trimmed}.gateways 必须是数组`)
    const gateways: GatewayRule[] = []
    for (const [i, g] of (rec['gateways'] as unknown[]).entries()) {
      const at = `${prefix}.${trimmed}.gateways[${i}]`
      if (typeof g !== 'object' || g === null) throw new Error(`${at} 必须是 { ip, mac?, profile }`)
      const r = g as Record<string, unknown>
      const ip = typeof r['ip'] === 'string' ? r['ip'].trim() : ''
      if (!isGatewayIp(ip)) throw new Error(`${at}.ip 不是合法的 IP 地址`)
      let mac: string | undefined
      if (r['mac'] !== undefined && r['mac'] !== '') {
        mac = typeof r['mac'] === 'string' ? normalizeMac(r['mac']) : undefined
        if (mac === undefined) throw new Error(`${at}.mac 不是合法的 MAC 地址`)
      }
      const profile = typeof r['profile'] === 'string' ? r['profile'].trim() : ''
      if (!staticNames.has(profile)) throw new Error(`${at}.profile 必须是已有的静态 Profile${profile ? `（${profile} 不存在或不是静态 Profile）` : ''}`)
      const id: GatewayId = { ip, ...(mac ? { mac } : {}) }
      if (gateways.some((x) => x.ip === ip && x.mac === mac)) throw new Error(`${at} 与前面的映射重复（${gatewayText(id)}）`)
      gateways.push({ ...id, profile })
    }
    const fallback = rec['fallback']
    if (fallback !== undefined && (typeof fallback !== 'string' || !staticNames.has(fallback))) throw new Error(`${prefix}.${trimmed}.fallback 必须是已有的静态 Profile`)
    out[trimmed] = { kind: 'smart', gateways, ...(typeof fallback === 'string' ? { fallback } : {}) }
  }
  return out
}

/** 引用了某个静态 Profile 的智能 Profile（映射目标或 fallback），按名字排序。 */
export function smartProfilesUsing(smart: SmartProfiles | undefined, staticName: string): string[] {
  return Object.entries(smart ?? {})
    .filter(([, d]) => d.fallback === staticName || d.gateways.some((g) => g.profile === staticName))
    .map(([n]) => n)
    .sort()
}
