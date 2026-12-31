import type { ProjectContext } from './types'
import { defaultGit } from '../update/selfUpdate'
import { integrationLocationOf, type IntegrationLocation } from '../git/integrationDir'
import { integrationDirMissing } from '../../shared/integrationDir'

/**
 * 按主工作分支读写文件时用的目录 = 主工作目录（检出主工作分支的目录，本机看板 TK-47），不是项目的仓库目录 `repoPath`：
 * 仓库目录检出的是仓库默认分支、主工作分支检出在另一个 worktree 的项目里，两者是不同的目录。
 * 文件树 / 文件预览 / 文件链接 / 在 Finder 中显示 / 文件预览下的输入都从这里取根目录；话题入库（RepoDocService）自己解析同一规则。
 */

/** 主工作目录的位置：项目上下文提供（每次调用重新解析，主工作分支换了位置下一次调用就跟过去）；上下文没有时（测试的假上下文）就地解析。 */
export async function integrationLocationOfCtx(ctx: Pick<ProjectContext, 'cfg' | 'integrationLocation'>): Promise<IntegrationLocation> {
  return ctx.integrationLocation ? ctx.integrationLocation() : integrationLocationOf(ctx.cfg, (cwd, args) => defaultGit(cwd, [...args]))
}

/** 按主工作分支读写文件的根目录；主工作目录还没创建时抛错说明原因（不报路径错误）。 */
export async function projectFileRoot(ctx: Pick<ProjectContext, 'cfg' | 'integrationLocation'>): Promise<string> {
  const loc = await integrationLocationOfCtx(ctx)
  if (!loc.exists) throw new Error(integrationDirMissing({ dir: loc.dir, branch: loc.branch }))
  return loc.dir
}
