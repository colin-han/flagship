/** mermaid 图渲染的纯逻辑（TK-225）：加载器注入，失败回退显示源码。 */

export interface MermaidLike {
  initialize(config: Record<string, unknown>): void
  render(id: string, source: string): Promise<{ svg: string }>
}

export type DiagramResult = { ok: true; svg: string } | { ok: false; error: string }

/** mermaid 渲染时挂在 document 上的临时节点（id 与 `d<id>`），失败时它可能不清理（TK-433）。 */
export interface ResidueDocument {
  getElementById(id: string): { remove(): void } | null
}

/** 删除 render 失败后残留在文档里的临时节点（存在才删）。 */
export function removeMermaidResidue(id: string, doc: ResidueDocument | undefined = globalThis.document): void {
  if (!doc) return
  for (const nodeId of [id, `d${id}`]) doc.getElementById(nodeId)?.remove()
}

/** 跟随明暗主题：深色用 mermaid 的 dark 主题，其余 default。 */
export const mermaidTheme = (prefersDark: boolean): 'dark' | 'default' => (prefersDark ? 'dark' : 'default')

/**
 * 渲染一段 mermaid 源码。securityLevel 固定 strict（禁用脚本与点击回调）；
 * 加载或渲染失败（含语法错误）返回 error，调用方显示源码与错误提示。
 * 失败时不让 mermaid 把错误图画到 document.body 上（suppressErrorRendering），并清掉它残留的临时节点（TK-433）。
 */
export async function renderDiagram(source: string, load: () => Promise<MermaidLike>, opts: { id: string; prefersDark: boolean; doc?: ResidueDocument }): Promise<DiagramResult> {
  try {
    const m = await load()
    m.initialize({ startOnLoad: false, securityLevel: 'strict', theme: mermaidTheme(opts.prefersDark), suppressErrorRendering: true })
    const { svg } = await m.render(opts.id, source)
    return { ok: true, svg }
  } catch (e) {
    removeMermaidResidue(opts.id, opts.doc)
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** react-markdown 的 hast 节点里取 mermaid 代码块的源码；不是 mermaid 围栏代码返回 undefined。 */
export function mermaidSourceOf(node: unknown): string | undefined {
  const pre = node as { tagName?: string; children?: Array<{ tagName?: string; properties?: { className?: unknown }; children?: Array<{ type?: string; value?: string }> }> } | undefined
  const code = pre?.children?.[0]
  if (!code || code.tagName !== 'code') return undefined
  const cls = code.properties?.className
  const classes = Array.isArray(cls) ? cls : typeof cls === 'string' ? cls.split(/\s+/) : []
  if (!classes.includes('language-mermaid')) return undefined
  return (code.children ?? []).map((c) => (c.type === 'text' ? (c.value ?? '') : '')).join('').replace(/\n$/, '')
}
