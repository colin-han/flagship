import type { ProjectConfig, SessionConfig } from '@shared/types'
import type { SetupDraft } from '@shared/setupDraft'
import { buildProjectConfig, SLUG_RE, slugify } from './newProjectLogic'

/** 路径的最后一段（界面里不引 node:path） */
export const baseName = (p: string): string => p.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? ''

/** 建项目助手的项目标识：按名称生成，不合法（如全中文）时按仓库目录名，再不行用 project */
export function setupSlugOf(name: string, repoPath: string): string {
  for (const s of [slugify(name), slugify(baseName(repoPath))]) if (SLUG_RE.test(s)) return s
  return 'project'
}

/** 用助手草案拼出项目配置（其余项与手动表单的默认值一致：默认会话、默认 worktree 目录、默认模型 Profile）。 */
export function setupProjectConfig(
  draft: SetupDraft,
  opts: { repoPath: string; slug: string; worktreeRoot: string; modelProfile: string },
  defaults: SessionConfig[]
): ProjectConfig {
  return buildProjectConfig(
    {
      name: draft.settings.name,
      slug: opts.slug,
      repoPath: opts.repoPath,
      mainBranch: draft.settings.mainBranch,
      goal: draft.settings.goal,
      worktreeRoot: opts.worktreeRoot,
      modelProfile: opts.modelProfile
    },
    defaults
  )
}

/** 创建按钮不可用的原因（null = 可以创建） */
export function setupCreateBlock(draft: SetupDraft | null, slug: string, worktreeRoot: string, modelProfile: string, defaultsLoaded: boolean): string | null {
  if (!draft) return '助手还没启动'
  if (!defaultsLoaded) return '正在加载默认会话配置…'
  if (draft.settings.name.trim() === '') return '还没有项目名称'
  if (draft.settings.mainBranch.trim() === '') return '还没有确认主工作分支'
  if (!SLUG_RE.test(slug)) return '项目标识不合法'
  if (worktreeRoot.trim() === '') return '正在计算 worktree 目录…'
  if (modelProfile.trim() === '') return '请先在设置页创建模型 Profile'
  return null
}
