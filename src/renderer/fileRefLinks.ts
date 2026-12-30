import { useEffect, useMemo, useState } from 'react'
import { absPathRegex, extractFileCandidates, fileRefOf, normalizeFileRef } from '@shared/fileRefs'
import { REF_HREF_PREFIX } from './refLinks'
import { useStore } from './store'
import { fileRootOf, useIntegrationDir } from './integrationDir'

/**
 * Markdown 里的文件引用（TK-488）：行内代码 / 链接地址 / 主工作目录绝对路径指向「主工作目录里真实存在的文件」时变成可点击链接，
 * 点击在详情面板预览（`file:<相对路径>[:行号]`）。存在性由主进程批量校验并缓存（只读，限定在主工作目录内），校验通过前保持原样文字。
 * 「主工作目录的绝对路径」的根目录由主进程解析后给出（integrationDir.ts，本机看板 TK-47）：它是检出主工作分支的目录，
 * 不一定是项目的仓库目录 repoPath（仓库目录检出的是仓库默认分支时两者不同）。
 */

interface MdNode {
  type: string
  value?: string
  url?: string
  title?: string | null
  children?: MdNode[]
}

/** 存在性缓存：`<slug>\0<路径>` → 是否存在；按项目隔离，进程内常驻（文件内容变化不频繁，重启或新项目重新校验）。 */
const cache = new Map<string, boolean>()
const pending = new Set<string>()
const listeners = new Set<() => void>()
const keyOf = (slug: string, path: string): string => `${slug}\0${path}`

/** 测试 / 切项目用：清空缓存。 */
export function resetFileExistenceCache(): void {
  cache.clear()
  pending.clear()
}

function checkMissing(slug: string, paths: string[]): void {
  const missing = paths.filter((p) => !cache.has(keyOf(slug, p)) && !pending.has(keyOf(slug, p)))
  if (missing.length === 0) return
  for (const p of missing) pending.add(keyOf(slug, p))
  window.flagship
    .fileRefsCheck(missing)
    .then((res) => {
      for (const p of missing) cache.set(keyOf(slug, p), res[p] === true)
    })
    .catch(() => {
      for (const p of missing) cache.set(keyOf(slug, p), false)
    })
    .finally(() => {
      for (const p of missing) pending.delete(keyOf(slug, p))
      for (const l of listeners) l()
    })
}

export interface FileRefContext {
  exists: (path: string) => boolean
  repoRoot: string | undefined
  /** 缓存版本：校验结果到达后变化，用来让 remark 插件重新创建 */
  version: number
}

/** 识别 markdown 里的文件候选并批量校验；返回给 remark 插件用的上下文。 */
export function useFileRefContext(markdown: string): FileRefContext {
  const slug = useStore((s) => s.currentSlug)
  const projectRepoPath = useStore((s) => s.projects.find((p) => p.slug === s.currentSlug)?.repoPath)
  useIntegrationDir(slug ?? '')
  const repoRoot = slug === null ? undefined : fileRootOf(slug, projectRepoPath)
  const [version, setVersion] = useState(0)
  const candidates = useMemo(() => (slug === null ? [] : extractFileCandidates(markdown, repoRoot)), [markdown, repoRoot, slug])
  useEffect(() => {
    const l = (): void => setVersion((v) => v + 1)
    listeners.add(l)
    return () => void listeners.delete(l)
  }, [])
  useEffect(() => {
    if (slug !== null && candidates.length > 0) checkMissing(slug, candidates)
  }, [slug, candidates])
  return useMemo(() => ({ exists: (path) => slug !== null && cache.get(keyOf(slug, path)) === true, repoRoot, version }), [slug, repoRoot, version])
}

const linkOf = (ref: string, children: MdNode[], title: string): MdNode => ({ type: 'link', url: `${REF_HREF_PREFIX}${ref}`, title, children })

function transform(node: MdNode, ctx: FileRefContext, absRe: RegExp | undefined): void {
  if (!node.children) return
  const out: MdNode[] = []
  for (const child of node.children) {
    if (child.type === 'inlineCode' && child.value !== undefined) {
      const r = normalizeFileRef(child.value, ctx.repoRoot)
      out.push(r && ctx.exists(r.path) ? linkOf(fileRefOf(r.path, r.line), [child], `预览 ${r.path}`) : child)
    } else if (child.type === 'link' && child.url !== undefined && !child.url.startsWith(REF_HREF_PREFIX)) {
      const r = normalizeFileRef(child.url, ctx.repoRoot)
      if (r && ctx.exists(r.path)) {
        child.url = `${REF_HREF_PREFIX}${fileRefOf(r.path, r.line)}`
        child.title = `预览 ${r.path}`
      }
      out.push(child)
    } else if (child.type === 'text' && child.value !== undefined && absRe) {
      const text = child.value
      let pos = 0
      const pieces: MdNode[] = []
      for (const m of text.matchAll(absRe)) {
        const r = normalizeFileRef(m[0], ctx.repoRoot)
        if (!r || !ctx.exists(r.path)) continue
        if (m.index > pos) pieces.push({ type: 'text', value: text.slice(pos, m.index) })
        pieces.push(linkOf(fileRefOf(r.path, r.line), [{ type: 'text', value: m[0] }], `预览 ${r.path}`))
        pos = m.index + m[0].length
      }
      if (pieces.length === 0) out.push(child)
      else {
        if (pos < text.length) pieces.push({ type: 'text', value: text.slice(pos) })
        out.push(...pieces)
      }
    } else {
      if (child.type !== 'link' && child.type !== 'linkReference') transform(child, ctx, absRe)
      out.push(child)
    }
  }
  node.children = out
}

/** remark 插件工厂：ctx 变化（校验结果到达）时重新创建。 */
export function remarkFileLinks(ctx: FileRefContext): () => (tree: MdNode) => void {
  const absRe = ctx.repoRoot ? absPathRegex(ctx.repoRoot) : undefined
  return () => (tree) => transform(tree, ctx, absRe)
}
