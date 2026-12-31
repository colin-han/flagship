import { readFile, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectConfig } from '../../shared/types'
import { DISCUSSION_SUFFIX, mergeMessages, type ArtifactDiscussionFile, type ArtifactMessage } from '../../shared/artifacts'
import { commitPaths, withArtifactLock, type ArtifactGitDeps } from '../artifacts/artifactGit'
import { gitFnRunner, integrationLocationOf, type IntegrationCfg } from '../git/integrationDir'
import { integrationDirMissing } from '../../shared/integrationDir'
import { scanArtifacts } from '../artifacts/scan'
import type { BoardStore } from '../store/boardStore'
import { writeFileAtomic } from '../store/atomicFile'
import type { RepoDocService } from './repoDocService'

/**
 * Artifact → 文档话题的一次性迁移（D-74 §7）：app 升级后首次打开配置了 `artifactDir` 的项目时执行，可重入（失败下次打开重试）。
 * 1. 有讨论记录或被 Pin 的文档，各新建一个已定论、绑定该文件的话题，记录按原时间与发言人导入（已绑定过的文件跳过）；
 * 2. 主工作分支上用一个提交删除全部 `.discussion.json`（回复不入库）；
 * 3. `artifacts/state.json` 改名留档，写完成标记。
 * 仓库里的读、删、提交都在主工作目录（检出主工作分支的目录，本机看板 TK-47）进行，不在仓库目录 `repoPath`。
 */

export const MIGRATION_MARKER = 'migrated-to-discussions.json'
export const MIGRATION_COMMIT_MESSAGE = 'chore: Artifact 话题迁移为文档话题'
const USER = 'user'

export interface ArtifactMigrationDeps {
  /** worktreeRoot 可省略：省略时主工作分支没有检出的项目直接用仓库目录 */
  cfg: () => IntegrationCfg & Pick<ProjectConfig, 'artifactDir'>
  /** 项目数据目录 */
  dataDir: string
  board: BoardStore
  repoDocs: RepoDocService
  git: ArtifactGitDeps
  /** 新话题的订阅者（Architect 的会话名）；项目没有 Architect 时为 undefined */
  architect: () => string | undefined
  now: () => number
  log?: (m: string) => void
}

export interface ArtifactMigrationResult {
  /** 本次新建的话题 */
  created: string[]
  /** 删除的话题文件数 */
  removed: number
  /** 之前已经迁移过 / 没有配置 Artifact 目录 */
  skipped: boolean
}

interface StateFile {
  pending?: Record<string, ArtifactMessage[]>
  pins?: string[]
}

const validMessages = (raw: unknown): ArtifactMessage[] =>
  Array.isArray(raw) ? raw.filter((m): m is ArtifactMessage => typeof (m as ArtifactMessage | undefined)?.at === 'string' && typeof (m as ArtifactMessage).actor === 'string' && typeof (m as ArtifactMessage).body === 'string') : []

async function readJson<T>(path: string): Promise<T | undefined> {
  const text = await readFile(path, 'utf8').catch(() => '')
  if (text === '') return undefined
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

export async function migrateArtifacts(d: ArtifactMigrationDeps): Promise<ArtifactMigrationResult> {
  const { mainBranch, artifactDir } = d.cfg()
  const markerPath = join(d.dataDir, 'artifacts', MIGRATION_MARKER)
  if (!artifactDir || (await stat(markerPath).catch(() => undefined))) return { created: [], removed: 0, skipped: true }
  const loc = await integrationLocationOf(d.cfg(), gitFnRunner(d.git.git))
  if (!loc.exists) throw new Error(integrationDirMissing({ dir: loc.dir, branch: mainBranch }))
  const repo = loc.dir
  const root = join(repo, artifactDir)
  const statePath = join(d.dataDir, 'artifacts', 'state.json')
  const state = (await readJson<StateFile>(statePath)) ?? {}
  const pins = new Set(Array.isArray(state.pins) ? state.pins.filter((p) => typeof p === 'string') : [])
  const docs = await scanArtifacts(root)
  const subscriber = d.architect()
  const created: string[] = []
  for (const doc of docs) {
    const stored = validMessages((await readJson<ArtifactDiscussionFile>(join(root, doc.discussion)))?.messages)
    const messages = mergeMessages(stored, validMessages(state.pending?.[doc.id]))
    const pinned = pins.has(doc.id)
    if (messages.length === 0 && !pinned) continue
    const path = `${artifactDir}/${doc.main}`
    // 可重入：这个文件已经有话题（上次迁移到一半）就跳过
    if (await d.repoDocs.boundTo(path)) continue
    const disc = await d.board.createDiscussion({
      title: doc.title,
      body: '',
      needsUser: false,
      createdBy: subscriber ?? USER,
      ...(subscriber ? { subscribers: [subscriber] } : {}),
      entries: messages.map((m) => ({ at: m.at, author: m.actor, body: m.body })),
      status: 'settled',
      pinned
    })
    try {
      await d.repoDocs.bind(disc.id, path, 'flagship')
    } catch (e) {
      // 绑定失败（如路径不符合新规则）：话题与记录已导入，留给用户 / Architect 之后绑定
      d.log?.(`[迁移] Artifact ${doc.id} → ${disc.id}：绑定 ${path} 失败：${e instanceof Error ? e.message : String(e)}`)
    }
    created.push(disc.id)
  }
  // 一个提交删除全部 .discussion.json（只删被 git 跟踪的；未跟踪的不动）
  const removed = await withArtifactLock(
    repo,
    mainBranch,
    async () => {
      const r = await d.git.git(repo, ['ls-files', '-z', '--', artifactDir])
      const files = r.stdout.split('\0').filter((p) => p.toLowerCase().endsWith(DISCUSSION_SUFFIX))
      if (files.length === 0) return 0
      const rm = await d.git.git(repo, ['--literal-pathspecs', 'rm', '-q', '--', ...files])
      if (rm.code !== 0) throw new Error(`git rm 失败：${rm.stderr.trim()}`)
      await commitPaths(repo, files, MIGRATION_COMMIT_MESSAGE, d.git)
      return files.length
    },
    d.git
  )
  // 文件夹文档的版本哈希不含话题文件，删除提交不会让正文多出一个版本；这里只刷新一次
  await d.repoDocs.sync()
  if (await stat(statePath).catch(() => undefined)) await rename(statePath, join(d.dataDir, 'artifacts', 'state.migrated.json'))
  await writeFileAtomic(markerPath, `${JSON.stringify({ migratedAt: new Date(d.now()).toISOString(), created, removed }, null, 2)}\n`)
  return { created, removed, skipped: false }
}
