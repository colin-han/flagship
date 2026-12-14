import { open, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'
import { FILE_PREVIEW_MAX_BYTES, MAX_FILE_CHECK, normalizeFileRef, previewKindByExt, type FilePreview } from '../../shared/fileRefs'

/**
 * 项目集成目录里的文件（TK-488）：存在校验与只读预览，一律限定在集成目录内。
 * 路径先规范化（拒绝 `..` / 绝对路径 / 特殊字符），再取真实路径校验仍在（真实的）集成目录内——符号链接指到目录外的一律当作不存在。
 */

const isInside = (base: string, p: string): boolean => {
  const r = relative(base, p)
  return r !== '' && !r.startsWith('..') && !isAbsolute(r)
}

export interface ResolvedFile {
  /** 规范化后的相对路径 */
  path: string
  /** 真实的绝对路径（已校验在集成目录内） */
  real: string
  size: number
}

/** 解析相对路径到集成目录内的真实文件；不合法 / 越界 / 不存在 / 不是普通文件返回 null。 */
export async function resolveProjectFile(root: string, rawPath: string): Promise<ResolvedFile | null> {
  const norm = normalizeFileRef(rawPath)
  if (!norm) return null
  const [realRoot, real] = await Promise.all([realpath(root).catch(() => undefined), realpath(join(root, ...norm.path.split('/'))).catch(() => undefined)])
  if (realRoot === undefined || real === undefined || !isInside(realRoot, real)) return null
  const st = await stat(real).catch(() => undefined)
  if (!st?.isFile()) return null
  return { path: norm.path, real, size: st.size }
}

/** 批量检查哪些路径是集成目录里真实存在的文件（最多 MAX_FILE_CHECK 个，超出的忽略）。 */
export async function checkProjectFiles(root: string, paths: readonly string[]): Promise<Record<string, boolean>> {
  const unique = [...new Set(paths)].slice(0, MAX_FILE_CHECK)
  const out: Record<string, boolean> = {}
  await Promise.all(unique.map(async (p) => void (out[p] = (await resolveProjectFile(root, p)) !== null)))
  return out
}

const IMAGE_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon' }

/** 前 8KB 里有 NUL 字节就当二进制。 */
const looksBinary = (buf: Buffer): boolean => buf.subarray(0, 8000).includes(0)

export interface PreviewDeps {
  /** 文件最后一次提交（没有记录返回 undefined） */
  lastCommit(path: string): Promise<FilePreview['lastCommit']>
  /** html 文件的预览地址（沙箱 iframe 加载）；缺省不提供 */
  htmlUrl?(path: string): string
}

/** 文件预览（只读）：md / 文本给全文，html 给预览地址，图片给 data URL，二进制与超过 1MB 的文件只给基本信息。 */
export async function previewProjectFile(root: string, rawPath: string, deps: PreviewDeps): Promise<FilePreview | null> {
  const f = await resolveProjectFile(root, rawPath)
  if (!f) return null
  const base: FilePreview = { path: f.path, size: f.size, kind: previewKindByExt(f.path) }
  const lastCommit = await deps.lastCommit(f.path).catch(() => undefined)
  if (lastCommit) base.lastCommit = lastCommit
  if (f.size > FILE_PREVIEW_MAX_BYTES) return { ...base, kind: 'toolarge' }
  const handle = await open(f.real, 'r').catch(() => undefined)
  if (!handle) return null
  try {
    const buf = Buffer.alloc(f.size)
    const { bytesRead } = await handle.read(buf, 0, f.size, 0)
    const data = buf.subarray(0, bytesRead)
    if (base.kind === 'image') {
      const ext = f.path.slice(f.path.lastIndexOf('.') + 1).toLowerCase()
      return { ...base, imageUrl: `data:${IMAGE_MIME[ext] ?? 'application/octet-stream'};base64,${data.toString('base64')}` }
    }
    if (looksBinary(data)) return { ...base, kind: 'binary' }
    if (base.kind === 'html') return { ...base, ...(deps.htmlUrl ? { htmlUrl: deps.htmlUrl(f.path) } : {}), text: data.toString('utf8') }
    return { ...base, text: data.toString('utf8') }
  } finally {
    await handle.close()
  }
}

/** 预览协议用：`file:<相对路径>` 文档的资源目录 = 主文件所在目录（真实路径，已校验在集成目录内）；不合法 / 不存在返回 undefined。 */
export async function projectFileBaseDir(root: string, rawPath: string): Promise<string | undefined> {
  const f = await resolveProjectFile(root, rawPath)
  if (!f) return undefined
  return join(f.real, '..')
}

export const projectFileName = (path: string): string => basename(path)
