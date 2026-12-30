import { open, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { FILE_PREVIEW_IMAGE_MAX_BYTES, FILE_PREVIEW_MAX_BYTES, MAX_FILE_CHECK, invisibleCharsReason, normalizeFileRef, previewKindByExt, stripBom, type FilePreview, type RepoTreeResult } from '../../shared/fileRefs'
import type { GitRunner } from '../update/selfUpdate'

/**
 * 项目主工作目录里的文件（TK-488）：存在校验与只读预览，一律限定在主工作目录内。
 * 路径先规范化（拒绝 `..` / 绝对路径 / 特殊字符），再取真实路径校验仍在（真实的）主工作目录内——符号链接指到目录外的一律当作不存在。
 */

export const isInside = (base: string, p: string): boolean => {
  const r = relative(base, p)
  return r !== '' && !r.startsWith('..') && !isAbsolute(r)
}

export interface ResolvedFile {
  /** 规范化后的相对路径 */
  path: string
  /** 真实的绝对路径（已校验在主工作目录内） */
  real: string
  size: number
}

/**
 * 解析相对路径到主工作目录内的真实文件；不合法 / 越界 / 不存在 / 不是普通文件返回 null。
 * 调用方给的是一个明确的路径（文件树、预览、@ 文件），所以没有扩展名的文件也算（D-7），不限于 markdown 里识别文件引用用的常见文件名。
 */
export async function resolveProjectFile(root: string, rawPath: string): Promise<ResolvedFile | null> {
  const norm = normalizeFileRef(rawPath, undefined, { anyName: true })
  if (!norm || norm.path.split('/').some((s) => s.toLowerCase() === '.git')) return null
  const [realRoot, real] = await Promise.all([realpath(root).catch(() => undefined), realpath(join(root, ...norm.path.split('/'))).catch(() => undefined)])
  if (realRoot === undefined || real === undefined || !isInside(realRoot, real)) return null
  if (relative(realRoot, real).split(sep).some((s) => s.toLowerCase() === '.git')) return null
  const st = await stat(real).catch(() => undefined)
  if (!st?.isFile()) return null
  return { path: norm.path, real, size: st.size }
}

/** 批量检查哪些路径是主工作目录里真实存在的文件（最多 MAX_FILE_CHECK 个，超出的忽略）。 */
export async function checkProjectFiles(root: string, paths: readonly string[]): Promise<Record<string, boolean>> {
  const unique = [...new Set(paths)].slice(0, MAX_FILE_CHECK)
  const out: Record<string, boolean> = {}
  await Promise.all(unique.map(async (p) => void (out[p] = (await resolveProjectFile(root, p)) !== null)))
  return out
}

const IMAGE_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', avif: 'image/avif' }

/** 文件大小的人话写法：1MB 起用 MB（最多一位小数），更小的用 KB。 */
const sizeText = (bytes: number): string => (bytes >= 1024 * 1024 ? `${Number((bytes / 1024 / 1024).toFixed(1))} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)

export interface PreviewDeps {
  /** 文件最后一次提交（没有记录返回 undefined） */
  lastCommit(path: string): Promise<FilePreview['lastCommit']>
  /** html 文件的预览地址（沙箱 iframe 加载）；缺省不提供 */
  htmlUrl?(path: string): string
}

/**
 * 文件预览（只读，本机看板 D-7）：md / 文本给全文（开头的 BOM 去掉），html 给预览地址，图片给 data URL（上限 10MB）；
 * 其余文件上限 1MB；含不可见字符（NUL、制表 / 换行 / 回车 / 换页以外的控制字符、非法 UTF-8，整个文件都查）的文件
 * 与超过上限的文件只给基本信息和原因（`reason`）——这两种结果下不能发起讨论。
 */
export async function previewProjectFile(root: string, rawPath: string, deps: PreviewDeps): Promise<FilePreview | null> {
  const f = await resolveProjectFile(root, rawPath)
  if (!f) return null
  const base: FilePreview = { path: f.path, size: f.size, kind: previewKindByExt(f.path) }
  const lastCommit = await deps.lastCommit(f.path).catch(() => undefined)
  if (lastCommit) base.lastCommit = lastCommit
  const image = base.kind === 'image'
  const limit = image ? FILE_PREVIEW_IMAGE_MAX_BYTES : FILE_PREVIEW_MAX_BYTES
  if (f.size > limit) return { ...base, kind: 'toolarge', reason: `${image ? '图片' : '文件'} ${sizeText(f.size)}，超过${image ? '图片' : '文本'}预览上限 ${sizeText(limit)}` }
  const handle = await open(f.real, 'r').catch(() => undefined)
  if (!handle) return null
  try {
    const buf = Buffer.alloc(f.size)
    const { bytesRead } = await handle.read(buf, 0, f.size, 0)
    const data = buf.subarray(0, bytesRead)
    if (image) {
      const ext = f.path.slice(f.path.lastIndexOf('.') + 1).toLowerCase()
      return { ...base, imageUrl: `data:${IMAGE_MIME[ext] ?? 'application/octet-stream'};base64,${data.toString('base64')}` }
    }
    const problem = invisibleCharsReason(data)
    if (problem) return { ...base, kind: 'binary', reason: `文件含不可见字符（${problem}），不提供预览` }
    const text = stripBom(data.toString('utf8'))
    if (base.kind === 'html') return { ...base, ...(deps.htmlUrl ? { htmlUrl: deps.htmlUrl(f.path) } : {}), text }
    return { ...base, text }
  } finally {
    await handle.close()
  }
}

/** 预览协议用：`file:<相对路径>` 文档的资源目录 = 主文件所在目录（真实路径，已校验在主工作目录内）；不合法 / 不存在返回 undefined。 */
export async function projectFileBaseDir(root: string, rawPath: string): Promise<string | undefined> {
  const f = await resolveProjectFile(root, rawPath)
  if (!f) return undefined
  return join(f.real, '..')
}

export const projectFileName = (path: string): string => basename(path)

// ---------- 文件树（TK-32：右栏「文件」页，只读，限定在主工作目录内） ----------

/** 一次 ls-files 最多返回多少个条目，超过截断。 */
export const REPO_TREE_MAX_ENTRIES = 20_000
/** ls-files 的超时（ms）。 */
export const REPO_TREE_TIMEOUT_MS = 10_000

/** 明确排除的路径段（即使它们没被 .gitignore 忽略）：`.git` 内部、依赖、app 自己的游离 worktree。 */
export const repoTreeExcluded = (path: string): boolean => {
  const seg = path.split('/')
  return seg.includes('.git') || seg.includes('node_modules') || (seg[0] === '.claude' && seg[1] === 'worktrees')
}

/**
 * 主工作目录里 git 关心的文件：`git ls-files -z --cached --others --exclude-standard`
 * （已跟踪的 + 未跟踪但没被忽略的；忽略的与 `.git` 内部 git 本来就不列）。git 失败向上抛（界面显示错误与重试）。
 */
export async function repoTreeEntries(root: string, git: GitRunner): Promise<RepoTreeResult> {
  const out = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
  const files: string[] = []
  let truncated = false
  for (const entry of out.split('\0')) {
    if (entry === '') continue
    const p = (entry.startsWith('./') ? entry.slice(2) : entry).split('\\').join('/')
    // 结尾是 / 的是未被忽略的嵌套仓库目录，它里面的文件由子仓库自己列（TK-610）
    if (p === '' || p.endsWith('/') || repoTreeExcluded(p)) continue
    if (files.length >= REPO_TREE_MAX_ENTRIES) {
      truncated = true
      break
    }
    files.push(p)
  }
  return { files, truncated }
}

/** 给 git 执行包一层超时（defaultGit 没有超时参数；到点拒绝，定时器不阻止进程退出）。 */
export function timeoutGit(git: GitRunner, timeoutMs: number): GitRunner {
  return (cwd, args) =>
    new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`git ls-files 超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs)
      ;(t as { unref?: () => void }).unref?.()
      git(cwd, args).then(
        (v) => {
          clearTimeout(t)
          resolve(v)
        },
        (e: unknown) => {
          clearTimeout(t)
          reject(e)
        }
      )
    })
}
