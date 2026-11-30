import type { ArtifactListItem, ArtifactSearchHit } from '@shared/artifacts'
import { ARTIFACT_PREVIEW_SCHEME } from '@shared/artifacts'
import { relativeTime } from '@shared/discussionLog'

/** md 里相对路径图片 → 预览协议地址（以文档主文件的预览地址为基准）；不是相对路径、基准不是预览协议、越界（..）返回 undefined。 */
export function resolveRelativeImage(base: string, src: string): string | undefined {
  if (src === '' || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//') || src.startsWith('/')) return undefined
  if (!base.startsWith(`${ARTIFACT_PREVIEW_SCHEME}://`)) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(src)
  } catch {
    return undefined
  }
  if (decoded.split(/[\\/]/).includes('..')) return undefined
  try {
    return new URL(src, base).href
  } catch {
    return undefined
  }
}

/** 列表行右侧的更新时间文案：刚刚 / N 分钟前 / … */
export const artifactTimeText = (mtime: number, now: number): string => relativeTime(new Date(mtime).toISOString(), new Date(now))

/**
 * 搜索结果 → 列表项：按命中顺序、同一文档只留一次，并用最新列表里的 Pin / 未入库状态覆盖（列表比搜索结果新）。
 * 列表里已经没有的文档（刚被改名 / 删除）丢弃。
 */
export function itemsFromHits(hits: readonly ArtifactSearchHit[], list: readonly ArtifactListItem[]): ArtifactListItem[] {
  const byId = new Map(list.map((d) => [d.id, d]))
  const seen = new Set<string>()
  const out: ArtifactListItem[] = []
  for (const h of hits) {
    const cur = byId.get(h.doc.id)
    if (!cur || seen.has(cur.id)) continue
    seen.add(cur.id)
    out.push(cur)
  }
  return out
}

/** 改名对话框的校验提示：空、没变化、单文件文档的扩展名必须仍是 md / html。 */
export function renameProblem(doc: Pick<ArtifactListItem, 'id' | 'folder' | 'kind'>, next: string): string | null {
  const t = next.trim()
  if (t === '') return '新路径不能为空'
  if (t === doc.id) return '路径没有变化'
  if (!doc.folder && !/\.(md|markdown|html|htm)$/i.test(t)) return '文档的扩展名必须是 .md 或 .html'
  return null
}
