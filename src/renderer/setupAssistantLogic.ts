import type { SetupDraft } from '@shared/setupDraft'
import { SLUG_RE } from '@shared/projectDefaults'

/** 「创建项目」按钮不可用的原因（null = 可以创建）；默认会话、worktree 目录、模型 Profile 由主进程在创建时补齐与校验 */
export function setupCreateBlock(draft: SetupDraft | null, slug: string): string | null {
  if (!draft) return '助手还没启动'
  if (draft.settings.name.trim() === '') return '还没有项目名称'
  if (draft.settings.mainBranch.trim() === '') return '还没有确认主工作分支'
  if (!SLUG_RE.test(slug)) return '项目标识不合法'
  return null
}
