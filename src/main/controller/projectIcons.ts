import { realpath } from 'node:fs/promises'
import { isFileIcon, normalizeIcon, type IconDataResult } from '../../shared/projectIcon'
import { integrationDirMissing } from '../../shared/integrationDir'
import { IconFileCache, listIconCandidates, relativeInRepo } from '../project/iconFile'
import { integrationLocationOf } from '../git/integrationDir'
import { defaultGit } from '../update/selfUpdate'
import { validateSlug } from '../store/projectStore'
import type { ProjectConfig } from '../../shared/types'
import type { AppController } from '../appController'

/** ProjectIconService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type ProjectIconServiceHost = Pick<AppController, 'contexts' | 'deps' | 'store'>

/** 主工作目录位置缓存多久（每次解析要起 git 进程；图标在侧栏里频繁重绘） */
const ROOT_TTL_MS = 30_000

type RootResult = { dir: string; error?: undefined } | { dir?: undefined; error: string }

/**
 * 项目图标文件（TK-99）。
 * 图标是主工作分支上的文件，所以**已有项目**的图标一律在主工作目录（检出主工作分支的目录，本机看板 TK-48）里找，
 * 不碰项目的仓库目录 repoPath——仓库目录检出的可能是别的分支，那个分支上可以没有这个文件。
 * 新建项目表单 / 建项目助手里项目还不存在（项目创建是这条规则的例外），按界面给的仓库目录找：界面同时给出 slug，
 * slug 对得上一个已有项目、且仓库目录也与它一致时，才按已有项目处理。
 */
export class ProjectIconService {
  /** 仓库图标文件的读取缓存（按 mtime，TK-99） */
  private readonly iconFiles: IconFileCache
  /** 已有项目的主工作目录（按 slug 缓存一小段时间） */
  private readonly roots = new Map<string, { repoPath: string; at: number; result: RootResult }>()

  private readonly h: ProjectIconServiceHost

  constructor(h: ProjectIconServiceHost) {
    this.h = h
    this.iconFiles = new IconFileCache({ rasterize: h.deps.rasterizeIcon })
  }

  private async projectOf(slug: string): Promise<ProjectConfig | undefined> {
    try {
      validateSlug(slug)
    } catch {
      return undefined
    }
    return this.h.contexts.get(slug)?.cfg ?? this.h.store.get(slug).catch(() => undefined)
  }

  /** 已有项目的主工作目录；还没创建时返回原因（不退回仓库目录）。 */
  private async integrationRootOf(cfg: ProjectConfig): Promise<RootResult> {
    const hit = this.roots.get(cfg.slug)
    const now = Date.now()
    if (hit && hit.repoPath === cfg.repoPath && now - hit.at < ROOT_TTL_MS) return hit.result
    const loc = await integrationLocationOf(cfg, (cwd, args) => defaultGit(cwd, [...args]))
    const r: RootResult = loc.exists ? { dir: loc.dir } : { error: integrationDirMissing({ dir: loc.dir, branch: loc.branch }) }
    this.roots.set(cfg.slug, { repoPath: cfg.repoPath, at: now, result: r })
    return r
  }

  /**
   * 图标文件所在的目录。slug 是已有项目、且界面给的仓库目录就是它的仓库目录时用该项目的主工作目录；
   * 否则（项目还不存在）用界面给的仓库目录。
   */
  async iconRootDir(slug: string, repoPath: string): Promise<string> {
    const r = await this.rootOf(slug, repoPath)
    if (r.error !== undefined) throw new Error(r.error)
    return r.dir ?? repoPath
  }

  private async rootOf(slug: string, repoPath: string): Promise<{ dir?: string; error?: undefined } | RootResult> {
    if (slug === '') return {}
    const cfg = await this.projectOf(slug)
    if (!cfg) return {}
    // 仓库目录一致才认（新建项目时 slug 可能临时与某个已有项目相同）
    const same = cfg.repoPath === repoPath || (await realpath(cfg.repoPath).catch(() => '')) === (await realpath(repoPath).catch(() => ''))
    return same ? this.integrationRootOf(cfg) : {}
  }

  /** 项目配置的图标是仓库文件时返回其 data URL；文件删除 / 超限 / 越界等失败返回原因（界面回退为默认图标并显示原因）。 */
  async projectIconData(slug: string): Promise<IconDataResult> {
    const cfg = await this.projectOf(slug)
    if (!cfg) return { ok: false, reason: `项目 ${slug} 不存在` }
    const icon = normalizeIcon(cfg.icon).icon
    if (!isFileIcon(icon)) return { ok: false, reason: '该项目没有使用仓库文件作为图标' }
    const root = await this.integrationRootOf(cfg)
    return root.dir !== undefined ? this.iconFiles.read(root.dir, icon.path) : { ok: false, reason: root.error }
  }

  /** 预览仓库里的某个图片文件（选择器 / 项目设置页）。 */
  async previewIconFile(slug: string, repoPath: string, path: string): Promise<IconDataResult> {
    const root = await this.rootOf(slug, repoPath)
    return root.error !== undefined ? { ok: false, reason: root.error } : this.iconFiles.read(root.dir ?? repoPath, path)
  }

  async listIconCandidates(slug: string, repoPath: string): Promise<string[]> {
    return listIconCandidates(await this.iconRootDir(slug, repoPath))
  }

  async relativizeIconFile(slug: string, repoPath: string, absFile: string): Promise<{ path: string } | { error: string }> {
    return relativeInRepo(await this.iconRootDir(slug, repoPath), absFile) as Promise<{ path: string } | { error: string }>
  }
}
