// 转发关联逻辑在 shared（main 侧也要用来判断"未送达"）；这里保持 renderer 原有的导入路径。
export * from '@shared/routing'

/** 会话名去掉项目前缀（`<slug>-` 或 dev 的 `<slug>-dev-`），如 flagship-architect → architect。 */
export function shortTarget(name: string, slug: string | null): string {
  if (!slug) return name
  for (const prefix of [`${slug}-dev-`, `${slug}-`]) {
    if (name.startsWith(prefix) && name.length > prefix.length) return name.slice(prefix.length)
  }
  return name
}
