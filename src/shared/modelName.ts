/** 模型 id 的易读名称与"是否与配置一致"的判定（TK-89）。映射集中在这里，未知 id 原样显示。 */

const FAMILIES: Record<string, string> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable', mythos: 'Mythos' }

/** 去掉 `[1m]` 之类的后缀与日期后缀，转小写。 */
export function normalizeModelId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]\s*$/, '')
    .replace(/[@-]\d{8}$/, '')
}

/** 配置值是否带 `[1m]`（扩展上下文）标记。 */
export const hasExtendedContext = (configured: string): boolean => /\[1m\]/i.test(configured)

/** `claude-opus-5-5` → `Opus 5.5`；`claude-3-5-sonnet-20241022` → `Sonnet 3.5`；未知 id 原样返回。 */
export function familyAndVersion(id: string): { family: string; version: string } | undefined {
  const n = normalizeModelId(id)
  const m = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?$/.exec(n)
  if (m) return { family: FAMILIES[m[1]], version: m[3] ? `${m[2]}.${m[3]}` : m[2] }
  const legacy = /^claude-(\d+)(?:-(\d+))?-(opus|sonnet|haiku)$/.exec(n)
  if (legacy) return { family: FAMILIES[legacy[3]], version: legacy[2] ? `${legacy[1]}.${legacy[2]}` : legacy[1] }
  return undefined
}

/** 易读名；configured 带 `[1m]` 时加 ` · 1M`。 */
export function modelDisplayName(actual: string, configured?: string): string {
  const fv = familyAndVersion(actual)
  const base = fv ? `${fv.family} ${fv.version}` : actual
  return configured !== undefined && hasExtendedContext(configured) ? `${base} · 1M` : base
}

/** 是否官方（Anthropic）模型 id。 */
export const isClaudeModel = (id: string): boolean => normalizeModelId(id).startsWith('claude-')

/**
 * 实际模型是否与配置一致：
 * - 配置为别名 opus / sonnet / haiku（可带 `[1m]`）：实际必须是同系列的 claude-* 模型；
 * - 配置为完整 id（claude-*）：规范化后相等；
 * - 其他（第三方模型名）：规范化后相等，或互为前缀。
 */
export function matchesConfiguredModel(configured: string, actual: string): boolean {
  const c = normalizeModelId(configured)
  const a = normalizeModelId(actual)
  if (c === '' || a === '') return true // 没有可比的信息：不报警
  if (c in FAMILIES) return a.startsWith(`claude-${c}-`)
  if (c === a) return true
  if (c.startsWith('claude-')) return a.startsWith(c) || c.startsWith(a)
  return a.startsWith(c) || c.startsWith(a)
}
