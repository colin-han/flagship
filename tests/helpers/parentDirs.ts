import { existsSync } from 'node:fs'
import path from 'node:path'
import { ensureWorktree } from '../../src/main/git/gitService'
import { scanSubRepoRisks } from '../../src/main/git/subRepoRisk'
import { subRepoRiskTitle } from '../../src/shared/subRepoRisk'
import { createDetached } from '../../src/main/git/appDirs'
import { ParentDirs, type ParentDirsDeps } from '../../src/main/review/parentDirs'

/** 与真实装配相同的父任务目录（controller/contextFactory.ts），会话名、初始化、占用检测由用例决定。 */
export function makeParentDirs(o: { data: string; repo: string; root: string; git: ParentDirsDeps['git'] } & Partial<Omit<ParentDirsDeps, 'repo' | 'dir'>>): ParentDirs {
  const { data, repo, root, git, ...over } = o
  return new ParentDirs({
    dir: data,
    repo: () => repo,
    taken: () => false,
    pathOf: async (name) => path.join(root, name),
    git,
    exists: async (p) => existsSync(p),
    subRepoRisk: async (dir) => (await scanSubRepoRisks(repo, [dir])).map(subRepoRiskTitle).join('；') || undefined,
    inUse: async () => undefined,
    create: (name, branch) => createDetached({ git, ensure: ensureWorktree, repo, dir: path.join(root, name), parking: `demo/${name}`, branch }),
    setup: async () => undefined,
    notifyUser: async () => undefined,
    now: Date.now,
    log: () => undefined,
    ...over
  })
}
