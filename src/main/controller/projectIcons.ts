import { isFileIcon, normalizeIcon, type IconDataResult } from '../../shared/projectIcon'
import { IconFileCache, listIconCandidates, relativeInRepo } from '../project/iconFile'

import { validateSlug } from '../store/projectStore'
import type { AppController } from '../appController'

/** ProjectIconService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type ProjectIconServiceHost = Pick<AppController, 'contexts' | 'deps' | 'store'>

/** 项目图标文件（TK-99） */
export class ProjectIconService {
  /** 仓库图标文件的读取缓存（按 mtime，TK-99） */
  private readonly iconFiles: IconFileCache

  private readonly h: ProjectIconServiceHost

  constructor(h: ProjectIconServiceHost) {
    this.h = h
    this.iconFiles = new IconFileCache({ rasterize: h.deps.rasterizeIcon })
  }

  /** 项目配置的图标是仓库文件时返回其 data URL；文件删除 / 超限 / 越界等失败返回原因（界面回退为默认图标并显示原因）。 */
  async projectIconData(slug: string): Promise<IconDataResult> {
    validateSlug(slug)
    const cfg = this.h.contexts.get(slug)?.cfg ?? (await this.h.store.get(slug))
    if (!cfg) return { ok: false, reason: `项目 ${slug} 不存在` }
    const icon = normalizeIcon(cfg.icon).icon
    if (!isFileIcon(icon)) return { ok: false, reason: '该项目没有使用仓库文件作为图标' }
    return this.iconFiles.read(cfg.repoPath, icon.path)
  }

  previewIconFile(repoPath: string, path: string): Promise<IconDataResult> {
    return this.iconFiles.read(repoPath, path)
  }

  listIconCandidates(repoPath: string): Promise<string[]> {
    return listIconCandidates(repoPath)
  }

  relativizeIconFile(repoPath: string, absFile: string): Promise<{ path: string } | { error: string }> {
    return relativeInRepo(repoPath, absFile) as Promise<{ path: string } | { error: string }>
  }
}
