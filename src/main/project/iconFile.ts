import { promises as fs } from 'node:fs'
import path from 'node:path'
import { ICON_FILE_EXTS, ICON_FILE_MAX_BYTES, iconFileExt, validateIconPath, type IconDataResult } from '../../shared/projectIcon'

/** 项目图标文件的读取结果：成功返回 data URL，失败给出原因（界面回退到默认图标并显示原因）。 */
export type IconFileResult = IconDataResult

export interface IconFileFs {
  realpath: (p: string) => Promise<string>
  stat: (p: string) => Promise<{ isFile: boolean; size: number; mtimeMs: number }>
  readFile: (p: string) => Promise<Buffer>
  /** 列出目录项（失败返回空） */
  readdir: (p: string) => Promise<Array<{ name: string; isDirectory: boolean; isFile: boolean }>>
}

export const realIconFs: IconFileFs = {
  realpath: (p) => fs.realpath(p),
  stat: async (p) => {
    const s = await fs.stat(p)
    return { isFile: s.isFile(), size: s.size, mtimeMs: s.mtimeMs }
  },
  readFile: (p) => fs.readFile(p),
  readdir: async (p) => {
    try {
      return (await fs.readdir(p, { withFileTypes: true })).map((d) => ({ name: d.name, isDirectory: d.isDirectory(), isFile: d.isFile() }))
    } catch {
      return []
    }
  }
}

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }

/** realFile 是否位于 realRepo 之内（含子目录；不含 realRepo 自身）。两者都须是 realpath 之后的绝对路径。 */
export function isInside(realRepo: string, realFile: string): boolean {
  const rel = path.relative(realRepo, realFile)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * SVG 清理：即使通过 <img> 的 data URL 渲染脚本也不会执行，这里仍做防御性清理——
 * 去掉 script / foreignObject / iframe / object / embed / style 中的 @import、事件属性（on*）、
 * javascript: 与外部引用（href / xlink:href / src / url(...) 指向非 # 且非 data: 的地址）。
 */
export function sanitizeSvg(svg: string): string {
  let s = svg
  s = s.replace(/<!--[\s\S]*?-->/g, '')
  s = s.replace(/<\s*(script|foreignObject|iframe|object|embed|audio|video)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
  s = s.replace(/<\s*(script|foreignObject|iframe|object|embed|audio|video)\b[^>]*\/?>/gi, '')
  s = s.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  s = s.replace(/\s((?:xlink:)?href|src)\s*=\s*("([^"]*)"|'([^']*)')/gi, (m, attr: string, _q: string, d: string | undefined, sq: string | undefined) => {
    const v = (d ?? sq ?? '').trim()
    return v.startsWith('#') || /^data:image\//i.test(v) ? m : ` ${attr}=""`
  })
  s = s.replace(/@import[^;]*;?/gi, '')
  s = s.replace(/url\(\s*(['"]?)(?!#|data:image\/)[^)]*\1\s*\)/gi, 'none')
  s = s.replace(/javascript\s*:/gi, '')
  return s
}

export interface IconFileDeps {
  fs?: IconFileFs
  /** ico / icns 转 png（Electron nativeImage，按文件路径读取）；失败返回 undefined */
  rasterize?: (file: string) => Buffer | undefined
}

/**
 * 读取项目仓库中的图标文件（TK-99）：
 * - 路径先做纯字符串校验（相对路径、不越界、格式白名单）；
 * - 再用 realpath 解析仓库与文件，真实路径必须位于仓库目录之内（拒绝 `..`、绝对路径与越界的符号链接）；
 * - 必须是普通文件、不超过 2MB；svg 清理后以 data URL 返回；ico / icns 转成 png。
 */
export async function readIconFile(repoPath: string, rel: string, deps: IconFileDeps = {}): Promise<IconFileResult & { mtimeMs?: number; size?: number }> {
  const f = deps.fs ?? realIconFs
  const v = validateIconPath(rel)
  if (v.error !== undefined) return { ok: false, reason: v.error }
  let realRepo: string
  let realFile: string
  try {
    realRepo = await f.realpath(repoPath)
  } catch {
    return { ok: false, reason: '项目仓库目录不存在或无法访问' }
  }
  try {
    realFile = await f.realpath(path.join(realRepo, v.path))
  } catch {
    return { ok: false, reason: `文件不存在：${v.path}` }
  }
  if (!isInside(realRepo, realFile)) return { ok: false, reason: '文件必须位于项目仓库目录内（不允许越界路径或指向仓库外的符号链接）' }
  let st: { isFile: boolean; size: number; mtimeMs: number }
  try {
    st = await f.stat(realFile)
  } catch {
    return { ok: false, reason: `无法读取文件：${v.path}` }
  }
  if (!st.isFile) return { ok: false, reason: '不是普通文件' }
  if (st.size > ICON_FILE_MAX_BYTES) return { ok: false, reason: `文件过大（${(st.size / 1024 / 1024).toFixed(1)}MB），上限 ${ICON_FILE_MAX_BYTES / 1024 / 1024}MB` }
  const ext = iconFileExt(v.path)
  try {
    if (ext === 'ico' || ext === 'icns') {
      const png = deps.rasterize?.(realFile)
      if (!png || png.length === 0) return { ok: false, reason: `无法解析 ${ext} 文件` }
      return { ok: true, dataUrl: `data:image/png;base64,${png.toString('base64')}`, mtimeMs: st.mtimeMs, size: st.size }
    }
    const buf = await f.readFile(realFile)
    if (ext === 'svg') {
      const clean = sanitizeSvg(buf.toString('utf8'))
      if (!/<svg[\s>]/i.test(clean)) return { ok: false, reason: '不是有效的 SVG 文件' }
      return { ok: true, dataUrl: `data:image/svg+xml;base64,${Buffer.from(clean, 'utf8').toString('base64')}`, mtimeMs: st.mtimeMs, size: st.size }
    }
    const mime = MIME[ext]
    if (!mime) return { ok: false, reason: `不支持的格式 ${ext}` }
    return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}`, mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return { ok: false, reason: `读取文件失败：${v.path}` }
  }
}

/** 按文件 mtime + 大小缓存读取结果：文件没变就不重新读取 / 转码；文件变了（或被删除）立即刷新。 */
export class IconFileCache {
  private readonly cache = new Map<string, { mtimeMs: number; size: number; result: IconFileResult }>()

  constructor(private readonly deps: IconFileDeps = {}) {}

  async read(repoPath: string, rel: string): Promise<IconFileResult> {
    const key = `${repoPath}\n${rel}`
    const f = this.deps.fs ?? realIconFs
    const v = validateIconPath(rel)
    if (v.error === undefined) {
      try {
        const real = await f.realpath(path.join(await f.realpath(repoPath), v.path))
        const st = await f.stat(real)
        const hit = this.cache.get(key)
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.result
      } catch {
        // 文件被删除 / 无法访问：丢弃缓存，走完整读取拿到失败原因
        this.cache.delete(key)
      }
    }
    const r = await readIconFile(repoPath, rel, this.deps)
    if (r.ok && r.mtimeMs !== undefined && r.size !== undefined) this.cache.set(key, { mtimeMs: r.mtimeMs, size: r.size, result: { ok: true, dataUrl: r.dataUrl } })
    return r.ok ? { ok: true, dataUrl: r.dataUrl } : { ok: false, reason: r.reason }
  }
}

const CANDIDATE_DIRS = ['', 'resources', 'assets', 'public', 'docs']
const SKIP = new Set(['node_modules', '.git', 'dist', 'out', 'build', 'target', '.yarn'])
const NAME_RE = /(icon|logo)/i
export const ICON_CANDIDATE_LIMIT = 20
const MAX_DEPTH = 3

/**
 * 常见图标候选（一键选择）：仓库根目录与 resources/、assets/、public/、docs/ 下（深度 ≤ 3）文件名含 icon / logo 的图片，
 * 最多 20 个，浅层优先、同层按路径排序。返回相对路径（正斜杠）。
 */
export async function listIconCandidates(repoPath: string, deps: IconFileDeps = {}): Promise<string[]> {
  const f = deps.fs ?? realIconFs
  const found: Array<{ rel: string; depth: number }> = []
  const seen = new Set<string>()
  const walk = async (rel: string, depth: number, recurse: boolean): Promise<void> => {
    if (depth > MAX_DEPTH) return
    for (const e of await f.readdir(path.join(repoPath, rel))) {
      if (SKIP.has(e.name) || e.name.startsWith('.')) continue
      const childRel = rel === '' ? e.name : `${rel}/${e.name}`
      if (e.isFile && NAME_RE.test(e.name) && ICON_FILE_EXTS.includes(iconFileExt(e.name)) && !seen.has(childRel)) {
        seen.add(childRel)
        found.push({ rel: childRel, depth })
      } else if (e.isDirectory && recurse) await walk(childRel, depth + 1, true)
    }
  }
  for (const d of CANDIDATE_DIRS) await walk(d, d === '' ? 1 : 2, d !== '')
  return found
    .sort((a, b) => a.depth - b.depth || a.rel.localeCompare(b.rel))
    .slice(0, ICON_CANDIDATE_LIMIT)
    .map((x) => x.rel)
}

/** 把文件选择对话框选中的绝对路径换算成相对仓库根目录的路径；在仓库之外（含符号链接越界）返回 error。 */
export async function relativeInRepo(repoPath: string, absFile: string, deps: IconFileDeps = {}): Promise<{ path: string; error?: undefined } | { path?: undefined; error: string }> {
  const f = deps.fs ?? realIconFs
  try {
    const realRepo = await f.realpath(repoPath)
    const realFile = await f.realpath(absFile)
    if (!isInside(realRepo, realFile)) return { error: '所选文件不在项目仓库目录内，请选择仓库中的文件' }
    const v = validateIconPath(path.relative(realRepo, realFile).split(path.sep).join('/'))
    return v.error === undefined ? { path: v.path } : { error: v.error }
  } catch {
    return { error: '无法访问所选文件或项目仓库目录' }
  }
}
