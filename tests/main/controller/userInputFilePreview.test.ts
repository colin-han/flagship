import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UserInputService, type UserInputServiceHost } from '../../../src/main/controller/userInput'
import type { FlagshipEvent, ProjectConfig } from '../../../src/shared/types'

/** 文件预览下的输入分流（TK-488 / D-7）：已绑定 → 续写原讨论；md / html → 新建并绑定；其他文件（代码、图片，D-151）→ 新建普通讨论；含不可见字符 / 超过 1MB → 拒绝。 */

let dir: string
let repo: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fp-'))
  repo = join(dir, 'repo')
  await mkdir(join(repo, 'docs'), { recursive: true })
  await writeFile(join(repo, 'docs', 'a.md'), '# 文档')
  await writeFile(join(repo, 'src.ts'), 'export {}\n')
  await writeFile(join(repo, 'logo.png'), Buffer.from([137, 80, 78, 71, 0, 1]))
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
  /** 直接送达（TK-555） */
  injected: Array<{ session: string; text: string }>
  woken: string[]
}

type Input = { text: string; mentions?: string[] }

function makeRig(existingBound: boolean, direct = false): Rig {
  const events: FlagshipEvent[] = []
  /** 看板写入讨论记录时，同时记下主入口的那条输入 */
  const save = (targetRef: string, input: Input): number =>
    events.push({ seq: events.length + 1, ts: '2026-12-09T10:00:00.000Z', actor: 'user', kind: 'user_input', targetRef, entryNo: 1, ...input })
  const rig: Rig = { svc: undefined as unknown as UserInputService, openForFile: [], replies: [], created: [], events, bridge: [], injected: [], woken: [] }
  const cfg = { slug: 'demo', name: 'Demo', repoPath: repo, mainBranch: 'develop', sessions: [], ...(direct ? { directToArchitect: true } : {}) } as unknown as ProjectConfig
  const ctx = {
    cfg,
    sessionNames: { architect: 'demo-architect', triage: 'demo-triage' },
    bridge: { userInput: (text: string, seq?: number) => void rig.bridge.push(`${seq}:${text}`) },
    board: {
      createDiscussion: async (input: Record<string, unknown> & { input: Input; onSaved: (seq: number) => void }) => {
        rig.created.push(input)
        input.onSaved(save('D-7', input.input))
        return { id: 'D-7', repoPath: undefined }
      }
    },
    repoDocs: {
      openForFile: async (path: string, comment: string, subscriber: string, input: Input) => {
        rig.openForFile.push({ path, comment, subscriber })
        return { discussion: { id: existingBound ? 'D-3' : 'D-9', repoPath: path }, created: !existingBound, seq: existingBound ? 0 : save('D-9', input), fileExists: true }
      }
    },
    events: {}
  }
  const host = {
    requireBound: () => ctx,
    hibernate: { noteUserMessage: () => undefined },
    wakeSession: (_c: unknown, name: string) => void rig.woken.push(name),
    deliver: (_c: unknown, session: string, _key: string, text: string) => {
      rig.woken.push(session)
      rig.injected.push({ session, text })
    },
    replyDiscussion: async (_w: number, id: string, body: string, _s: undefined, input: Input) => {
      rig.replies.push({ id, body })
      save(id, input)
    }
  } as unknown as UserInputServiceHost
  rig.svc = new UserInputService(host)
  return rig
}

describe('打开「消息直达 Architect」（TK-555）', () => {
  it('文档 / 图片预览里的输入直接送给 architect，标记与原文不变，不经 triage', async () => {
    const rig = makeRig(false, true)
    await rig.svc.sendToFilePreview(1, 'docs/a.md', undefined, '帮我看看')
    await rig.svc.sendToFilePreview(1, 'logo.png', undefined, '换个颜色')
    expect(rig.bridge).toEqual([])
    expect(rig.injected.map((i) => i.session)).toEqual(['demo-architect', 'demo-architect'])
    expect(rig.injected[0].text).toContain('用户消息：[关于文档 docs/a.md，讨论 D-9]')
    expect(rig.injected[0].text).toMatch(/\n帮我看看$/)
    expect(rig.injected[1].text).toContain('用户消息：[关于文件 logo.png，讨论 D-7]')
    expect(rig.injected[1].text).toMatch(/\n换个颜色$/)
  })
})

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

  it('代码文件（D-151 不能绑定）：新建普通讨论，正文带路径与行号', async () => {
    const rig = makeRig(false)
    expect(await rig.svc.sendToFilePreview(1, 'src.ts', 12, '这里为什么这样写？')).toBe('D-7')
    expect(rig.openForFile).toHaveLength(0)
    expect((rig.created[0] as { body: string }).body).toContain('`src.ts:12`')
    expect((rig.created[0] as { repoPath?: string }).repoPath).toBeUndefined()
    expect(rig.bridge[0]).toContain('[关于文件 src.ts')
  })

  it('图片（不能绑定）：新建普通讨论，主题引用路径与行号，用户的话是第一条留言；标题用较短的第一行', async () => {
    const rig = makeRig(false)
    expect(await rig.svc.sendToFilePreview(1, 'logo.png', undefined, '这里为什么这样写？\n详细说明')).toBe('D-7')
    expect(rig.openForFile).toHaveLength(0)
    const c = rig.created[0] as { title: string; body: string; subscribers: string[]; entries: Array<{ author: string; body: string }>; createdBy: string }
    expect(c.title).toBe('这里为什么这样写？')
    expect(c.body).toContain('`logo.png`')
    expect(c.body).toContain('直改或任务')
    expect(c.subscribers).toEqual(['demo-architect'])
    expect(c.createdBy).toBe('user')
    expect(c.entries[0]).toMatchObject({ author: 'user', body: '这里为什么这样写？\n详细说明' })
    expect(rig.events.find((e) => e.kind === 'user_input')).toMatchObject({ targetRef: 'D-7', mentions: ['demo-architect'] })
    expect(rig.bridge[0]).toContain('[关于文件 logo.png，讨论 D-7]')
    expect(rig.woken).toEqual(['demo-architect'])
  })

  it('第一行太长时标题默认「关于 <文件名>」', async () => {
    const rig = makeRig(false)
    await rig.svc.sendToFilePreview(1, 'logo.png', undefined, '很'.repeat(60))
    expect((rig.created[0] as { title: string }).title).toBe('关于 logo.png')
  })

  it('含不可见字符的文件、超过 1MB 的文本文件（含 md）：不能转为讨论，拒绝且不新建任何东西', async () => {
    const rig = makeRig(false)
    await writeFile(join(repo, 'bin.ts'), 'export const a = 1\n\0\u0002')
    await expect(rig.svc.sendToFilePreview(1, 'bin.ts', undefined, 'x')).rejects.toThrow('该文件不能转为讨论：文件含不可见字符（含 NUL 字符（二进制文件））')
    await writeFile(join(repo, 'bad.md'), Buffer.from([0x23, 0x20, 0x41, 0xc3, 0x28]))
    await expect(rig.svc.sendToFilePreview(1, 'bad.md', undefined, 'x')).rejects.toThrow('该文件不能转为讨论：文件含不可见字符（不是合法的 UTF-8 文本）')
    await writeFile(join(repo, 'big.ts'), 'a'.repeat(1024 * 1024 + 1))
    await expect(rig.svc.sendToFilePreview(1, 'big.ts', undefined, 'x')).rejects.toThrow('该文件不能转为讨论：文件 1 MB，超过文本预览上限 1 MB')
    await writeFile(join(repo, 'big.md'), 'a'.repeat(1024 * 1024 + 1))
    await expect(rig.svc.sendToFilePreview(1, 'big.md', undefined, 'x')).rejects.toThrow('该文件不能转为讨论')
    // 超过 1MB 的图片不算文本：不能绑定，但照旧可以新建引用它的普通讨论
    await writeFile(join(repo, 'big.png'), Buffer.alloc(1024 * 1024 + 1, 1))
    expect(await rig.svc.sendToFilePreview(1, 'big.png', undefined, 'x')).toBe('D-7')
    expect(rig.created).toHaveLength(1)
    expect(rig.openForFile).toHaveLength(0)
    expect(rig.events.filter((e) => e.kind === 'user_input')).toHaveLength(1)
  })

  it('文件不存在 / 越界：报错，不新建任何东西', async () => {
    const rig = makeRig(false)
    await expect(rig.svc.sendToFilePreview(1, 'nope.ts', undefined, 'x')).rejects.toThrow('文件不存在')
    await expect(rig.svc.sendToFilePreview(1, '../outside.ts', undefined, 'x')).rejects.toThrow('文件不存在')
    expect(rig.created).toHaveLength(0)
    expect(rig.openForFile).toHaveLength(0)
  })
})
