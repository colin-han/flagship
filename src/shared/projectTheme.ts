/** 项目主题色（TK-135）：预设色、自定义色校验、按 slug 稳定分配默认色。纯函数，主进程与界面共用。 */

/** 预设主题色（亮色 / 暗色主题下都清晰：中等明度、饱和度较高；界面上只以色条 / 边框 / 淡底色使用，文字对比度不受影响）。 */
export const THEME_COLORS: readonly string[] = ['#3b6fd8', '#2f9e6e', '#d97b2a', '#c8473f', '#8a5ad6', '#1f9aa8', '#b8892a', '#cf4f94', '#5b8c2a', '#6b7280']

const HEX = /^#[0-9a-fA-F]{6}$/

export const isThemeColor = (c: unknown): c is string => typeof c === 'string' && HEX.test(c)

/** 稳定的字符串哈希（FNV-1a 32 位）。 */
function hash(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

interface ThemeSource {
  slug: string
  themeColor?: string
}

/**
 * 各项目的生效主题色：设置了合法 themeColor 的用它；其余按 slug 哈希在预设色里稳定分配，
 * 并尽量避开已被占用的颜色（先按 slug 排序依次分配，结果与传入顺序无关；预设色用尽才允许重复）。
 */
export function themeColors(projects: readonly ThemeSource[]): Map<string, string> {
  const out = new Map<string, string>()
  const used = new Set<string>()
  for (const p of projects) {
    if (isThemeColor(p.themeColor)) {
      out.set(p.slug, p.themeColor.toLowerCase())
      used.add(p.themeColor.toLowerCase())
    }
  }
  const rest = projects.filter((p) => !out.has(p.slug)).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
  for (const p of rest) {
    const start = hash(p.slug) % THEME_COLORS.length
    let pick = THEME_COLORS[start]
    for (let i = 0; i < THEME_COLORS.length; i++) {
      const c = THEME_COLORS[(start + i) % THEME_COLORS.length]
      if (!used.has(c)) {
        pick = c
        break
      }
    }
    out.set(p.slug, pick)
    used.add(pick)
  }
  return out
}

/** 单个项目的生效主题色。 */
export function themeColorOf(project: ThemeSource, all: readonly ThemeSource[]): string {
  const list = all.some((p) => p.slug === project.slug) ? all : [...all, project]
  return themeColors(list).get(project.slug) ?? THEME_COLORS[0]
}
