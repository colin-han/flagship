import { readFile, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'

/**
 * Artifact 预览协议（TK-339）：`flagship-artifact://<slug>/<文档 id（base64url）>/<相对路径>`。
 * 只允许读取该文档的「资源目录」内的文件：文件夹文档 = 文件夹本身；单文件文档 = 主文件所在的目录。
 * 解析后取真实路径再校验一次，防止符号链接跳出目录。界面用不带 allow-same-origin 的沙箱 iframe 加载 html。
 */

import { TOPIC_HEIGHT_MESSAGE, TOPIC_MAIN_FLOW } from '../../shared/discussionTopic'

export const ARTIFACT_SCHEME = 'flagship-artifact'

export const encodeDocId = (id: string): string => Buffer.from(id, 'utf8').toString('base64url')
export const decodeDocId = (s: string): string => Buffer.from(s, 'base64url').toString('utf8')

/** 文档主文件的预览 URL（界面加载 html / 解析 md 里相对路径的基准） */
export function artifactUrl(slug: string, docId: string, relPath: string): string {
  return `${ARTIFACT_SCHEME}://${slug}/${encodeDocId(docId)}/${relPath.split('/').map(encodeURIComponent).join('/')}`
}

/** 资源目录（绝对路径）：找不到项目 / 文档时返回 undefined */
export type BaseLookup = (slug: string, docId: string) => Promise<string | undefined>

const isInside = (base: string, p: string): boolean => {
  const r = relative(base, p)
  return r !== '' && !r.startsWith('..') && !isAbsolute(r)
}

/** 解析预览 URL 到磁盘文件；越界、找不到时返回错误说明。 */
export async function resolveArtifactUrl(url: string, lookup: BaseLookup): Promise<{ path: string } | { error: string; status: number }> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return { error: '不合法的地址', status: 400 }
  }
  if (u.protocol !== `${ARTIFACT_SCHEME}:`) return { error: '协议不符', status: 400 }
  const slug = u.hostname
  const [encoded, ...rest] = u.pathname.replace(/^\/+/, '').split('/')
  if (!encoded || rest.length === 0) return { error: '缺少文件路径', status: 400 }
  let docId: string
  let parts: string[]
  try {
    docId = decodeDocId(encoded)
    parts = rest.map(decodeURIComponent)
  } catch {
    return { error: '不合法的地址', status: 400 }
  }
  if (parts.some((p) => p === '..' || p.includes('/') || p.includes('\\') || p.includes('\0'))) return { error: '禁止访问文档目录以外的文件', status: 403 }
  const base = await lookup(slug, docId)
  if (base === undefined) return { error: '找不到文档', status: 404 }
  const target = resolve(join(base, ...parts))
  if (!isInside(resolve(base), target)) return { error: '禁止访问文档目录以外的文件', status: 403 }
  // 符号链接：真实路径也必须在（真实的）资源目录内
  const [realBase, realTarget] = await Promise.all([realpath(base).catch(() => undefined), realpath(target).catch(() => undefined)])
  if (realBase === undefined || realTarget === undefined) return { error: '文件不存在', status: 404 }
  if (!isInside(realBase, realTarget)) return { error: '禁止访问文档目录以外的文件', status: 403 }
  return { path: realTarget }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf'
}

export const mimeOf = (path: string): string => MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'

/**
 * 流式 html 主题注入的高度上报脚本（D-73）：ResizeObserver 监听 documentElement，向外层 postMessage 高度。
 * 只上报高度，不改沙箱权限（iframe 仍是 sandbox="allow-scripts"、无 same-origin）。
 */
export const TOPIC_HEIGHT_SCRIPT = `<script>(function(){var last=-1;function r(){var h=Math.ceil(Math.max(document.documentElement.scrollHeight,document.documentElement.offsetHeight));if(h!==last){last=h;parent.postMessage({type:'${TOPIC_HEIGHT_MESSAGE}',height:h},'*')}}if(typeof ResizeObserver==='function'){new ResizeObserver(r).observe(document.documentElement)}window.addEventListener('load',r);document.addEventListener('DOMContentLoaded',r);r()})();</script>`

/** 在 html 末尾（</body> 前，没有则追加）注入高度上报脚本。 */
export function injectTopicHeightScript(html: string): string {
  const i = html.toLowerCase().lastIndexOf('</body>')
  return i >= 0 ? `${html.slice(0, i)}${TOPIC_HEIGHT_SCRIPT}${html.slice(i)}` : `${html}${TOPIC_HEIGHT_SCRIPT}`
}

/** 是不是讨论流式主题的主文件（docId 为 discussion:*，路径恰好是顶层 index.html）：只有它注入高度脚本，*.slide.html 与其他文件不注入。 */
export function isFlowTopicMain(url: string): boolean {
  try {
    const u = new URL(url)
    const [encoded, ...rest] = u.pathname.replace(/^\/+/, '').split('/')
    return !!encoded && rest.length === 1 && decodeURIComponent(rest[0] as string) === TOPIC_MAIN_FLOW && decodeDocId(encoded).startsWith('discussion:')
  } catch {
    return false
  }
}

/** 协议处理：返回 Response（Electron protocol.handle 用） */
export async function serveArtifact(url: string, lookup: BaseLookup): Promise<Response> {
  const r = await resolveArtifactUrl(url, lookup)
  if ('error' in r) return new Response(r.error, { status: r.status, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  const body = await readFile(r.path).catch(() => undefined)
  if (body === undefined) return new Response('文件不存在', { status: 404 })
  if (isFlowTopicMain(url)) return new Response(injectTopicHeightScript(body.toString('utf8')), { status: 200, headers: { 'content-type': mimeOf(r.path), 'cache-control': 'no-store' } })
  return new Response(new Uint8Array(body), { status: 200, headers: { 'content-type': mimeOf(r.path), 'cache-control': 'no-store' } })
}
