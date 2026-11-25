import { describe, expect, it } from 'vitest'
import { TriageBridge, sanitizeInput, wrapInput } from '../../../src/main/project/triageBridge'
import type { Discussion, SessionStatus } from '../../../src/shared/types'

const d1: Discussion = {
  id: 'D-1',
  title: 'requirement',
  status: 'discussing',
  createdBy: 'flagship-app',
  subscribers: ['flagship-app', 'flagship-architect', 'flagship-worker-1'],
  linkedDocs: ['docs/requirements/'],
  createdAt: '2026-11-13T00:00:00.000Z',
  updatedAt: '2026-11-13T00:00:00.000Z',
  body: ''
}

function setup(initial: SessionStatus | undefined = 'idle') {
  let status: SessionStatus | undefined = initial
  const writes: { name: string; text: string }[] = []
  const bridge = new TriageBridge({
    write: (name, text) => writes.push({ name, text }),
    triageName: 'flagship-triage',
    getStatus: () => status
  })
  return {
    bridge,
    writes,
    setStatus: (s: SessionStatus | undefined) => {
      status = s
    }
  }
}

const unwrap = (t: string): string => {
  expect(t.startsWith('\x1b[200~')).toBe(true)
  expect(t.endsWith('\x1b[201~\r')).toBe(true)
  return t.slice('\x1b[200~'.length, -'\x1b[201~\r'.length)
}

describe('sanitizeInput', () => {
  it('normalizes newlines and strips control chars except \\n and \\t', () => {
    expect(sanitizeInput('a\r\nb\rc\x1b[201~d\x07e\x7ff\tg\x00')).toBe('a\nb\nc[201~de' + 'f\tg')
  })
  it('prefixes leading slash or bang (after whitespace)', () => {
    expect(sanitizeInput('/clear')).toBe('› /clear')
    expect(sanitizeInput('  !rm -rf x')).toBe('›   !rm -rf x')
    expect(sanitizeInput('\n /help')).toBe('› \n /help')
    expect(sanitizeInput('hi /clear')).toBe('hi /clear')
  })
})

describe('TriageBridge', () => {
  it('writes user input with the INPUT sequence', () => {
    const { bridge, writes } = setup()
    bridge.userInput('你好\n第二行')
    expect(writes).toEqual([{ name: 'flagship-triage', text: wrapInput('你好\n第二行') }])
    expect(wrapInput('x')).toBe('\x1b[200~x\x1b[201~\r')
  })

  it('带输入编号时首行加 [input #n] 标记，用户原文仍按 R7 清洗', () => {
    const { bridge, writes } = setup()
    bridge.userInput('你好', 12)
    bridge.userInput('/clear', 13)
    expect(unwrap(writes[0].text)).toBe('[input #12]\n你好')
    expect(unwrap(writes[1].text)).toBe('[input #13]\n› /clear')
  })

  it('带 @ 指名时在 [input #n] 后追加 [to: ...]，没有指名时不加', () => {
    const { bridge, writes } = setup()
    bridge.userInput('调一下按钮颜色', 20, ['p-worker-2', 'p-architect'])
    bridge.userInput('你好', 21, [])
    expect(unwrap(writes[0].text)).toBe('[input #20] [to: p-worker-2, p-architect]\n调一下按钮颜色')
    expect(unwrap(writes[1].text)).toBe('[input #21]\n你好')
  })

  it('configTargets 追加 [调整 Monitor <名>] / [调整 scheduler <名>]（TK-149）', () => {
    const { bridge, writes } = setup()
    bridge.userInput('阈值调高', 40, ['p-architect'], undefined, false, [{ kind: 'monitor', name: 'health-monitor' }, { kind: 'scheduler', name: 'daily' }])
    expect(unwrap(writes[0].text)).toBe('[input #40] [to: p-architect] [调整 Monitor health-monitor] [调整 scheduler daily]\n阈值调高')
  })

  it('TK-148：projectConfirmed 时追加 [已确认本项目]，与 [to: …] 并存；否则不加', () => {
    const { bridge, writes } = setup()
    bridge.userInput('a', 30, [], undefined, true)
    bridge.userInput('b', 31, ['p-worker-2'], undefined, true)
    bridge.userInput('c', 32, [], undefined, false)
    expect(unwrap(writes[0].text)).toBe('[input #30] [已确认本项目]\na')
    expect(unwrap(writes[1].text)).toBe('[input #31] [to: p-worker-2] [已确认本项目]\nb')
    expect(unwrap(writes[2].text)).toBe('[input #32]\nc')
  })

  it('同一编号的输入还在队列里时重发不会入队第二份；已写出后可以重发', () => {
    const { bridge, writes, setStatus } = setup('offline')
    bridge.userInput('hi', 5)
    bridge.userInput('hi', 5) // 重发：队列里已有 #5
    bridge.userInput('other', 6)
    setStatus('idle')
    bridge.flush()
    expect(writes.map((w) => unwrap(w.text))).toEqual(['[input #5]\nhi', '[input #6]\nother'])
    bridge.userInput('hi', 5) // 已送达 triage 后再次重发：正常写出
    expect(writes).toHaveLength(3)
  })

  it('带图片附件：正文之后追加「附件：」小节（[Image #n] 绝对路径），没有附件时不变', () => {
    const { bridge, writes } = setup()
    bridge.userInput('看这张图 [Image #1]', 30, [], [{ n: 1, path: '/d/p/attachments/a.png', mime: 'image/png' }])
    bridge.userInput('没有图', 31, ['p-architect'], [])
    expect(unwrap(writes[0].text)).toBe('[input #30]\n看这张图 [Image #1]\n\n附件：\n[Image #1] /d/p/attachments/a.png')
    expect(unwrap(writes[1].text)).toBe('[input #31] [to: p-architect]\n没有图')
  })

  it('已回答超时提醒：列出订阅者，提示更新状态', () => {
    const { bridge, writes } = setup()
    bridge.discussionAnsweredReminder(d1, 35)
    const payload = unwrap(writes[0].text)
    expect(payload).toContain('[flagship-event] 提醒：D-1《requirement》用户已回答超过 35 分钟')
    expect(payload).toContain('请用 SendMessage 提醒订阅者：flagship-architect, flagship-worker-1')
    expect(payload).toContain('请处理并更新状态')
  })

  it('triage bridge formats discussion event', () => {
    const { bridge, writes } = setup()
    bridge.discussionReplied(d1, '同意，先做 A')
    expect(writes).toHaveLength(1)
    const payload = unwrap(writes[0].text)
    expect(payload.startsWith('[flagship-event] 用户回复了 D-1')).toBe(true)
    expect(payload).toBe(
      '[flagship-event] 用户回复了 D-1《requirement》，请用 SendMessage 转发给订阅者：flagship-architect, flagship-worker-1。回复内容：\n同意，先做 A'
    )
    expect(payload).not.toContain('flagship-app')
  })

  it('sanitizes user input before writing', () => {
    const { bridge, writes } = setup()
    bridge.userInput('/clear\x1b[201~')
    expect(unwrap(writes[0].text)).toBe('› /clear[201~')
  })

  it('queues while waiting/offline and flushes in order once idle or busy', () => {
    const { bridge, writes, setStatus } = setup('waiting')
    bridge.userInput('one')
    bridge.discussionReplied(d1, 'two')
    expect(writes).toHaveLength(0)
    setStatus('offline')
    bridge.flush()
    expect(writes).toHaveLength(0)
    setStatus(undefined)
    bridge.flush()
    expect(writes).toHaveLength(0)
    setStatus('busy')
    bridge.flush()
    expect(writes.map((w) => unwrap(w.text))).toEqual([
      'one',
      expect.stringMatching(/^\[flagship-event\] 用户回复了 D-1/)
    ])
    bridge.flush()
    expect(writes).toHaveLength(2)
  })

  it('stops flushing when status changes mid-queue', () => {
    let status: SessionStatus = 'offline'
    const writes: string[] = []
    const bridge = new TriageBridge({
      write: (_n, text) => {
        writes.push(text)
        status = 'waiting' // 例如第一条消息触发了对话框
      },
      triageName: 'flagship-triage',
      getStatus: () => status
    })
    bridge.userInput('x')
    bridge.userInput('y')
    status = 'idle'
    bridge.flush()
    expect(writes.map(unwrap)).toEqual(['x'])
    status = 'idle'
    bridge.flush()
    expect(writes.map(unwrap)).toEqual(['x', 'y'])
  })

  it('holds the queue silently until the triage terminal is ready, then flushes in order', () => {
    let ready = false
    const writes: string[] = []
    const errors: unknown[] = []
    const bridge = new TriageBridge({
      write: (_n, text) => writes.push(text),
      triageName: 't',
      getStatus: () => 'idle',
      isReady: () => ready,
      onError: (e) => errors.push(e)
    })
    bridge.userInput('first')
    bridge.userInput('second')
    expect(writes).toEqual([])
    expect(errors).toEqual([])
    ready = true
    bridge.flush()
    expect(writes.map(unwrap)).toEqual(['first', 'second'])
  })

  it('keeps the item queued if write throws, never throws itself, reports via onError', () => {
    let fail = true
    const writes: string[] = []
    const errors: unknown[] = []
    const bridge = new TriageBridge({
      write: (_n, text) => {
        if (fail) throw new Error('pty 未连接')
        writes.push(text)
      },
      triageName: 't',
      getStatus: () => 'idle',
      onError: (e) => errors.push(e)
    })
    expect(() => bridge.userInput('a')).not.toThrow()
    expect(() => bridge.discussionReplied(d1, 'b')).not.toThrow()
    expect(errors).toHaveLength(2)
    expect(String(errors[0])).toMatch(/pty/)
    fail = false
    bridge.flush()
    expect(writes.map(unwrap)).toEqual(['a', expect.stringMatching(/^\[flagship-event\]/)])
  })

  it('does not throw without onError, or when onError throws', () => {
    const b1 = new TriageBridge({
      write: () => {
        throw new Error('x')
      },
      triageName: 't',
      getStatus: () => 'idle'
    })
    expect(() => b1.userInput('a')).not.toThrow()
    const b2 = new TriageBridge({
      write: () => {
        throw new Error('x')
      },
      triageName: 't',
      getStatus: () => 'idle',
      onError: () => {
        throw new Error('log failed')
      }
    })
    expect(() => b2.userInput('a')).not.toThrow()
  })

  it('reentrant flush from inside write neither duplicates nor drops', () => {
    let status: SessionStatus = 'offline'
    const writes: string[] = []
    const holder: { bridge?: TriageBridge } = {}
    holder.bridge = new TriageBridge({
      write: (_n, text) => {
        writes.push(text)
        holder.bridge?.flush() // 例如 write 同步触发了状态 change → main 调 flush()
      },
      triageName: 't',
      getStatus: () => status
    })
    holder.bridge.userInput('1')
    holder.bridge.userInput('2')
    holder.bridge.userInput('3')
    status = 'idle'
    holder.bridge.flush()
    expect(writes.map(unwrap)).toEqual(['1', '2', '3'])
    holder.bridge.userInput('4')
    expect(writes.map(unwrap)).toEqual(['1', '2', '3', '4'])
  })

  it('event with no session subscribers says so', () => {
    const { bridge, writes } = setup()
    bridge.discussionReplied({ ...d1, subscribers: ['flagship-app'] }, 'x')
    expect(unwrap(writes[0].text)).toContain('订阅者：（无）')
  })
})

describe('TriageBridge.notice（TK-300）', () => {
  it('把 app 通知原样写给 triage', () => {
    const { bridge, writes } = setup()
    bridge.notice('[flagship-event] 分诊反馈：#3 被 task-manager 转交给 architect')
    expect(unwrap(writes[0].text)).toBe('[flagship-event] 分诊反馈：#3 被 task-manager 转交给 architect')
  })
})

describe('TriageBridge：triage 休眠时先唤醒（TK-125）', () => {
  it('用户输入遇到 dormant → 触发 wake 并排队；唤醒后 flush 写出', () => {
    let status: SessionStatus = 'dormant'
    const writes: string[] = []
    let wakes = 0
    const bridge = new TriageBridge({ write: (_n, t) => void writes.push(t), triageName: 'flagship-triage', getStatus: () => status, wake: () => void (wakes += 1) })
    bridge.userInput('你好', 1)
    expect(wakes).toBe(1)
    expect(writes).toEqual([])
    expect(bridge.pending).toBe(1)
    status = 'idle'
    bridge.flush()
    expect(writes).toHaveLength(1)
    expect(unwrap(writes[0])).toBe('[input #1]\n你好')
  })
})

describe('TriageBridge：排队消息落盘与恢复（TK-296）', () => {
  function persistSetup(initial: SessionStatus = 'dormant') {
    let status: SessionStatus = initial
    let t = 1000
    const writes: string[] = []
    const stored = new Map<string, { text: string; createdAt: number }>()
    const bridge = new TriageBridge({
      write: (_n, text) => void writes.push(text),
      triageName: 'flagship-triage',
      getStatus: () => status,
      now: () => t,
      persist: { add: (e) => void stored.set(e.key, { text: e.text, createdAt: e.createdAt }), remove: (key) => void stored.delete(key) }
    })
    return { bridge, writes, stored, setStatus: (s: SessionStatus) => (status = s), tick: (ms: number) => (t += ms) }
  }

  it('立即写出的消息不落盘；排队的落盘，写出后删除；按入队顺序写出', () => {
    const { bridge, writes, stored, setStatus } = persistSetup('idle')
    bridge.userInput('立即写出', 1)
    expect(writes).toHaveLength(1)
    expect(stored.size).toBe(0)
    setStatus('dormant')
    bridge.userInput('排队一', 2)
    bridge.userInput('排队二', 3)
    bridge.discussionReplied(d1, '回复内容')
    expect(stored.size).toBe(3)
    expect([...stored.keys()].every((k) => k.startsWith('bridge:'))).toBe(true)
    setStatus('idle')
    bridge.flush()
    expect(writes.slice(1).map(unwrap)).toEqual(['[input #2]\n排队一', '[input #3]\n排队二', expect.stringContaining('用户回复了 D-1')])
    expect(stored.size).toBe(0)
  })

  it('app 重启：从落盘内容恢复到新实例，按原顺序补送；已重发的同编号输入不重复', () => {
    const first = persistSetup('dormant')
    first.bridge.userInput('甲', 1)
    first.bridge.userInput('乙', 2)
    const saved = [...first.stored].map(([key, v]) => ({ key, text: v.text }))
    expect(saved).toHaveLength(2)

    const second = persistSetup('dormant')
    second.bridge.userInput('乙', 2) // 重启后用户先点了"重新发送"
    for (const e of saved) second.bridge.restore(e)
    expect(second.bridge.pending).toBe(2) // 乙只有一份
    expect(second.bridge.queuedSeqs()).toEqual(new Set([1, 2]))
    second.setStatus('idle')
    second.bridge.flush()
    expect(second.writes.map(unwrap).sort()).toEqual(['[input #1]\n甲', '[input #2]\n乙'])
    expect(second.stored.size).toBe(0)
  })

  it('queuedSeqs 只含排队中的用户输入；writtenAt 记录写出时间，过了保留期返回 undefined', () => {
    const { bridge, setStatus, tick } = persistSetup('dormant')
    bridge.userInput('甲', 7)
    bridge.discussionReplied(d1, 'x')
    expect(bridge.queuedSeqs()).toEqual(new Set([7]))
    expect(bridge.writtenAt(7)).toBeUndefined()
    setStatus('idle')
    bridge.flush()
    expect(bridge.queuedSeqs().size).toBe(0)
    expect(bridge.writtenAt(7)).toBe(1000)
    tick(11 * 60_000)
    expect(bridge.writtenAt(7)).toBeUndefined()
  })
})
