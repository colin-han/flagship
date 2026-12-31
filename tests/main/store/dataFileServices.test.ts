/**
 * 自己读写 JSON 的服务（TK-726）：内容损坏时原文要留底，读取失败后不许覆盖。
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_REQUESTS_FILE, AgentControlService, type AgentControlDeps } from '../../../src/main/agentControl/agentControlService'
import { IssuesService } from '../../../src/main/controller/issues'
import { loadQuotaFile } from '../../../src/main/controller/quota'
import { CostService, type CostServiceDeps } from '../../../src/main/cost/costService'
import { CrossProjectService, type CrossProjectHost } from '../../../src/main/crossProject/crossProjectService'
import { ExternalMessageService, STATE_FILE, type ExternalMessageDeps } from '../../../src/main/external/externalMessageService'
import { AutoRelease, type AutoReleaseDeps } from '../../../src/main/fullTest/autoRelease'
import { BLAME_FILE, BlameService, type BlameDeps } from '../../../src/main/fullTest/blameService'
import { FULL_TEST_FILE, FullTestService, type FullTestDeps } from '../../../src/main/fullTest/fullTestService'
import { SMART_STATE_FILE, SmartProfileGate, type GatewaySource, type SmartGateHost } from '../../../src/main/network/smartGate'
import { ArchitectWaits } from '../../../src/main/project/architectWait'
import { ARCHIVE_REQUESTS_FILE, ArchiveRequestStore } from '../../../src/main/project/archiveRequestStore'
import { PendingInjectionStore } from '../../../src/main/project/pendingInjections'
import { SubRepoService, type SubRepoServiceDeps } from '../../../src/main/project/subRepoService'
import { MOUNTS_FILE } from '../../../src/main/git/subRepoMounts'
import { GRANTS_FILE, GrantBroker, type GrantBrokerDeps } from '../../../src/main/resources/grantBroker'
import { LOCKS_FILE, RESOURCES_FILE, ResourceService, type ResourceServiceDeps } from '../../../src/main/resources/resourceService'
import { APP_MERGE_FILE, AppMerger, type AppMergerDeps } from '../../../src/main/review/appMerger'
import { PARENT_DIRS_FILE } from '../../../src/main/git/appDirs'
import { ParentDirs, type ParentDirsDeps } from '../../../src/main/review/parentDirs'
import { ProjectSearchIndex, RECENT_FILE } from '../../../src/main/search/searchIndex'
import { SecretStore } from '../../../src/main/session/secretStore'
import { loadAppState } from '../../../src/main/store/appState'
import { writeFileAtomic } from '../../../src/main/store/atomicFile'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { COACH_FILE, MemoryCoach, type MemoryCoachDeps } from '../../../src/main/verify/memoryCoach'
import { VERIFY_FILE, VERIFY_RECORDS_FILE } from '../../../src/main/verify/verifier'
import { fakeCipher } from '../../helpers/fakeCipher'
import { makeVerifier } from '../../helpers/verifier'

const BAD = '{"counter": 41, 坏掉的内容'
let dir: string
const disposers: Array<() => void> = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'datafile-svc-'))
})
afterEach(async () => {
  for (const d of disposers.splice(0)) d()
  await rm(dir, { recursive: true, force: true })
})

const never = { now: () => 0, setTimer: () => 0, clearTimer: () => undefined }

function resources(): ResourceService {
  const s = new ResourceService({ dataDir: dir, ...never, sharedHolders: async () => 0, apply: async () => undefined, onChange: () => undefined, onPending: () => undefined, log: () => undefined } as ResourceServiceDeps)
  disposers.push(() => s.dispose())
  return s
}
const crossProject = (): CrossProjectService => {
  const host = {
    now: () => 0,
    resolve: async (q: string) => ({ slug: q, name: q, running: true, archived: false }),
    peers: async () => [],
    deliver: () => true,
    timeline: async () => undefined,
    nameOf: (s: string) => s
  } as unknown as CrossProjectHost
  return new CrossProjectService(join(dir, 'cross-project.json'), host)
}
const agentControl = (): AgentControlService =>
  new AgentControlService({
    dir,
    project: () => ({ slug: 'alpha', name: 'Alpha' }),
    handler: () => ({ tool: 't', read: async () => 'a', write: async () => undefined }),
    inject: () => undefined,
    timeline: async () => undefined,
    onChange: () => undefined,
    sessionEpoch: () => 'bg-1',
    ...never,
    log: () => undefined
  } as unknown as AgentControlDeps)
const submit = (s: AgentControlService): Promise<{ id: string }> =>
  s.submit({ caller: 'c', callerLabel: 'C', tool: 't', level: 'R1', reason: 'r', ops: [{ target: 'x', targetLabel: 'x', field: 'f', fieldLabel: 'f', before: 'a', after: 'b' }] })

interface Case {
  name: string
  file: string
  run: () => unknown
}

const cases: Case[] = [
  { name: '资源定义', file: RESOURCES_FILE, run: () => resources().start() },
  { name: '资源占用状态', file: LOCKS_FILE, run: () => resources().start() },
  {
    name: '资源询问状态',
    file: GRANTS_FILE,
    run: async () => {
      const b = new GrantBroker({ dataDir: dir, ...never, enabled: () => true, taskState: async () => 'open', resourceFree: () => true, kick: () => undefined, onUnanswered: () => undefined, onChange: () => undefined } as GrantBrokerDeps)
      disposers.push(() => b.dispose())
      await b.start()
    }
  },
  { name: '跨项目话题', file: 'cross-project.json', run: () => crossProject().ask('alpha', 'beta', '问') },
  { name: '告警状态', file: 'issues.json', run: () => new IssuesService({ dir, events: new EventLog(dir), now: () => 0, taskOpen: async () => false, discussionOpen: async () => false }).report({ text: '出错', issueKey: 'k' }) },
  { name: '额度状态', file: 'quota.json', run: () => loadQuotaFile(join(dir, 'quota.json')) },
  {
    name: '建项目助手会话记录',
    file: 'cost/setup-sessions.json',
    run: () => new CostService({ dataDir: dir } as CostServiceDeps).registerSetupSession({ sessionName: 's', repoPath: '/repo', startedAt: '' } as never)
  },
  {
    name: '自动发布状态',
    file: 'auto-release.json',
    run: async () => {
      const s = new AutoRelease({ dir, enabled: () => false, log: () => undefined } as unknown as AutoReleaseDeps)
      await s.request('a'.repeat(40))
      await s.stopped()
    }
  },
  { name: '失败归因队列', file: BLAME_FILE, run: () => new BlameService({ dir, log: () => undefined } as unknown as BlameDeps).enqueue({ commit: 'a' } as never) },
  { name: '全量测试状态', file: FULL_TEST_FILE, run: () => new FullTestService({ dir, log: () => undefined } as unknown as FullTestDeps).cancel() },
  {
    name: '合并前验证状态',
    file: VERIFY_FILE,
    run: () => makeVerifier({ dir, board: new BoardStore(dir, new EventLog(dir)), events: new EventLog(dir), git: async () => ({ code: 0, stdout: '', stderr: '' }), repo: () => ({ path: '/repo', mainBranch: 'develop' }), exec: async () => ({ ok: true, logFile: '' }) }).recover()
  },
  {
    name: '合并前验证记录',
    file: VERIFY_RECORDS_FILE,
    run: () => makeVerifier({ dir, board: new BoardStore(dir, new EventLog(dir)), events: new EventLog(dir), git: async () => ({ code: 0, stdout: '', stderr: '' }), repo: () => ({ path: '/repo', mainBranch: 'develop' }), exec: async () => ({ ok: true, logFile: '' }) }).records()
  },
  { name: '漏选记录', file: COACH_FILE, run: () => new MemoryCoach({ dir, config: () => undefined, log: () => undefined } as unknown as MemoryCoachDeps).view() },
  {
    name: '合并状态',
    file: APP_MERGE_FILE,
    run: () => new AppMerger({ dir, log: () => undefined, verifier: { recover: async () => undefined, stopped: async () => undefined }, parents: { list: async () => [] }, worktree: async () => '/repo' } as unknown as AppMergerDeps).recover()
  },
  { name: '父任务目录记录', file: PARENT_DIRS_FILE, run: () => new ParentDirs({ dir, log: () => undefined } as unknown as ParentDirsDeps).list() },
  { name: '等 Architect 的任务', file: 'architect-waits.json', run: () => new ArchitectWaits(dir, { send: () => undefined, cancel: () => undefined }).handled('TK-1') },
  { name: '待投递消息', file: 'pending-injections.json', run: () => new PendingInjectionStore(dir).add({ session: 's', key: 'k', text: 't', createdAt: 0 }) },
  {
    name: '子仓库挂载记录',
    file: MOUNTS_FILE,
    run: () => new SubRepoService({ dir, cfg: () => ({ subRepos: [{ path: 'web' }] }), log: () => undefined } as unknown as SubRepoServiceDeps).syncMounts()
  },
  { name: '归档请求', file: ARCHIVE_REQUESTS_FILE, run: () => new ArchiveRequestStore(dir).create({ slug: 'demo' }) },
  { name: '待确认请求', file: AGENT_REQUESTS_FILE, run: () => submit(agentControl()) },
  {
    name: '智能 Profile 确认',
    file: SMART_STATE_FILE,
    run: () =>
      new SmartProfileGate(
        dir,
        { referencedSmart: async () => new Set(), smartProfiles: () => ({}), broadcast: () => undefined, ensureVisible: () => undefined, localNetworkRelevant: () => false, log: () => undefined } as unknown as SmartGateHost,
        { isRunning: false, stop: () => undefined, gateway: undefined } as unknown as GatewaySource
      ).refresh()
  },
  { name: '密钥库', file: 'secrets.json', run: () => new SecretStore(dir, fakeCipher()).set({ A: '1' }) },
  {
    name: '外部消息',
    file: STATE_FILE,
    run: async () => {
      const s = new ExternalMessageService({ dataDir: dir, ...never, log: () => undefined } as unknown as ExternalMessageDeps)
      disposers.push(() => s.dispose())
      await s.start()
      await s.setCliTarget('x')
    }
  },
  { name: '窗口状态', file: 'state.json', run: () => loadAppState(join(dir, 'state.json')) },
  {
    name: '最近访问',
    file: RECENT_FILE,
    run: () => new ProjectSearchIndex({ dir, onChange: () => undefined } as never, () => 0).recordRecent('TK-1')
  }
]

const attempt = async (run: () => unknown): Promise<void> => {
  try {
    await run()
  } catch {
    // 有的服务把错误抛给调用方，有的自己记日志；这里只看文件的下场
  }
}

describe.each(cases)('$name（$file）', ({ file, run }) => {
  it('内容损坏：原文改名留底', async () => {
    const path = join(dir, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, BAD)
    await attempt(run)
    const kept = (await readdir(dirname(path))).filter((n) => n.startsWith(`${file.split('/').at(-1)}.corrupt-`))
    expect(kept).toHaveLength(1)
    expect(await readFile(join(dirname(path), kept[0]!), 'utf8')).toBe(BAD)
  })

  it('读取失败：之后不覆盖这个文件', async () => {
    const path = join(dir, file)
    await mkdir(path, { recursive: true })
    await attempt(run)
    await expect(writeFileAtomic(path, '{}')).rejects.toThrow('读取失败')
  })
})

describe('损坏后编号不从头再来', () => {
  const corrupt = async (file: string): Promise<void> => writeFile(join(dir, file), (await readFile(join(dir, file), 'utf8')).slice(0, -3))

  it('跨项目消息 X-n', async () => {
    expect((await crossProject().ask('alpha', 'beta', '一')).id).toBe('X-1')
    await writeFile(join(dir, 'cross-project.json'), '')
    expect((await crossProject().ask('alpha', 'beta', '二')).id).toBe('X-2')
  })

  it('旁路记录还没有时，从损坏的原文里找编号', async () => {
    await writeFile(join(dir, 'cross-project.json'), '{"counter": 7, "threads": [{"id": "X-9"')
    expect((await crossProject().ask('alpha', 'beta', '问')).id).toBe('X-10')
  })

  it('归档请求 AR-n', async () => {
    const first = await new ArchiveRequestStore(dir).create({ slug: 'a' })
    await corrupt(ARCHIVE_REQUESTS_FILE)
    expect((await new ArchiveRequestStore(dir).create({ slug: 'b' })).id).not.toBe(first.id)
  })

  it('待确认请求 C-n', async () => {
    const first = await submit(agentControl())
    await writeFile(join(dir, AGENT_REQUESTS_FILE), '')
    expect((await submit(agentControl())).id).not.toBe(first.id)
  })

  it('资源独占申请 XR-n', async () => {
    const s = resources()
    await s.start()
    const [first] = await s.request('demo', ['TK-1'], 'r')
    await writeFile(join(dir, LOCKS_FILE), '')
    const again = resources()
    await again.start()
    const [second] = await again.request('demo', ['TK-2'], 'r')
    expect(second!.id).not.toBe(first!.id)
  })
})
