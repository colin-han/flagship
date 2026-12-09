import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UserInputService, type UserInputServiceHost } from '../../../src/main/controller/userInput'
import type { FlagshipEvent, ProjectConfig } from '../../../src/shared/types'

/** 文件预览下的输入分流（TK-488）：已绑定 → 续写原讨论；md / html → 新建并绑定；其他类型 → 新建普通讨论。 */

let dir: string
let repo: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fp-'))
  repo = join(dir, 'repo')
  await mkdir(join(repo, 'docs'), { recursive: true })
  await writeFile(join(repo, 'docs', 'a.md'), '# 文档')
  await writeFile(join(repo, 'src.ts'), 'export {}\n')
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

interface Rig {
  svc: UserInputService
  openForFile: Array<{ path: string; comment: string; subscriber: string }>
  replies: Array<{ id: string; body: string }>
  created: Array<Record<string, unknown>>
  events: FlagshipEvent[]
  bridge: string[]
  woken: string[]
}

function makeRig(existingBound: boolean): Rig {
  const events: FlagshipEvent[] = []
  const rig: Rig = { svc: undefined as unknown as UserInputService, openForFile: [], replies: [], created: [], events, bridge: [], woken: [] }
  const cfg = { slug: 'demo', name: 'Demo', repoPath: repo, mainBranch: 'develop', sessions: [] } as unknown as ProjectConfig
  const ctx = {
    cfg,
    sessionNames: { architect: 'demo-architect', triage: 'demo-triage' },
    bridge: { userInput: (text: string, seq?: number) => void rig.bridge.push(`${seq}:${text}`) },
    board: {
      createDiscussion: async (input: Record<string, unknown>) => {
        rig.created.push(input)
        return { id: 'D-7', repoPath: undefined }
      }
    },
    repoDocs: {
      openForFile: async (path: string, comment: string, subscriber: string) => {
        rig.openForFile.push({ path, comment, subscriber })
        return { discussion: { id: existingBound ? 'D-3' : 'D-9', repoPath: path }, created: !existingBound, fileExists: true }
      }
    },
    events: {
      append: async (e: Partial<FlagshipEvent>) => {
        const ev = { seq: events.length + 1, ts: '2026-12-09T10:00:00.000Z', ...e } as FlagshipEvent
        events.push(ev)
        return ev
      }
    }
  }
  const host = {
    requireBound: () => ctx,
    hibernate: { noteUserMessage: () => undefined },
    wakeSession: (_c: unknown, name: string) => void rig.woken.push(name),
    replyDiscussion: async (_w: number, id: string, body: string) => void rig.replies.push({ id, body })
  } as unknown as UserInputServiceHost
  rig.svc = new UserInputService(host)
  return rig
}

describe('sendToFilePreview', () => {
  it('md 文件已绑定讨论：作为该讨论的回复，不新建讨论', async () => {
    const rig = makeRig(true)
    expect(await rig.svc.sendToFilePreview(1, 'docs/a.md', undefined, '这段需要改')).toBe('D-3')
    expect(rig.openForFile).toEqual([{ path: 'docs/a.md', comment: '这段需要改', subscriber: 'demo-architect' }])
    expect(rig.replies).toEqual([{ id: 'D-3', body: '这段需要改' }])
    expect(rig.created).toHaveLength(0)
    expect(rig.events.find((e) => e.kind === 'user_input')).toMatchObject({ targetRef: 'D-3' })
  })

  it('md 文件没有绑定：新建并绑定（走 @ 文件的现有路径），消息交 architect', async () => {
    const rig = makeRig(false)
    expect(await rig.svc.sendToFilePreview(1, 'docs/a.md', undefined, '帮我看看')).toBe('D-9')
    expect(rig.replies).toHaveLength(0)
    expect(rig.events.find((e) => e.kind === 'user_input')).toMatchObject({ targetRef: 'D-9', mentions: ['demo-architect'] })
    expect(rig.bridge[0]).toContain('[关于文档 docs/a.md，讨论 D-9]')
    expect(rig.woken).toEqual(['demo-architect'])
  })

  it('其他类型的文件：新建普通讨论（不绑定），主题引用路径与行号，用户的话是第一条留言；标题用较短的第一行', async () => {
    const rig = makeRig(false)
    expect(await rig.svc.sendToFilePreview(1, 'src.ts', 12, '这里为什么这样写？\n详细说明')).toBe('D-7')
    expect(rig.openForFile).toHaveLength(0)
    const c = rig.created[0] as { title: string; body: string; subscribers: string[]; entries: Array<{ author: string; body: string }>; createdBy: string }
    expect(c.title).toBe('这里为什么这样写？')
    expect(c.body).toContain('`src.ts:12`')
    expect(c.subscribers).toEqual(['demo-architect'])
    expect(c.createdBy).toBe('user')
    expect(c.entries[0]).toMatchObject({ author: 'user', body: '这里为什么这样写？\n详细说明' })
    expect(rig.events.find((e) => e.kind === 'user_input')).toMatchObject({ targetRef: 'D-7', mentions: ['demo-architect'] })
    expect(rig.bridge[0]).toContain('[关于文件 src.ts:12，讨论 D-7]')
    expect(rig.woken).toEqual(['demo-architect'])
  })

  it('第一行太长时标题默认「关于 <文件名>」', async () => {
    const rig = makeRig(false)
    await rig.svc.sendToFilePreview(1, 'src.ts', undefined, '很'.repeat(60))
    expect((rig.created[0] as { title: string }).title).toBe('关于 src.ts')
  })

  it('文件不存在 / 越界：报错，不新建任何东西', async () => {
    const rig = makeRig(false)
    await expect(rig.svc.sendToFilePreview(1, 'nope.ts', undefined, 'x')).rejects.toThrow('文件不存在')
    await expect(rig.svc.sendToFilePreview(1, '../outside.ts', undefined, 'x')).rejects.toThrow('文件不存在')
    expect(rig.created).toHaveLength(0)
    expect(rig.openForFile).toHaveLength(0)
  })
})
