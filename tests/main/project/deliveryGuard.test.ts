/**
 * 守护（D-173 模型 1，TK-729）：给会话发消息只走 InjectionService.deliver，发送方只给类别。
 * 绕过它直接写会话、直接入队或自己传开关时失败；确有理由的在下面登记并写明原因。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = fileURLToPath(new URL('../../../src', import.meta.url))

const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((f) => /\.tsx?$/.test(f))
  .map((f) => ({ path: relative(SRC, join(SRC, f)).split('\\').join('/'), code: readFileSync(join(SRC, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '') }))

interface Rule {
  name: string
  pattern: RegExp
  /** 文件 → 允许的理由 */
  allowed: Record<string, string>
}

const RULES: Rule[] = [
  {
    name: '直接入注入队列',
    pattern: /\.enqueueOnce\(/,
    allowed: {
      'main/controller/injection.ts': '唯一入口 deliver',
      'main/project/taskReview.ts': '注入队列自身（unpark）'
    }
  },
  {
    name: '直接写终端',
    pattern: /ptyHub\.write\(|pty\.write\(/,
    allowed: {
      'main/controller/injection.ts': '注入队列的写出口',
      'main/session/ptyHub.ts': '终端写入本身',
      'main/controller/contextFactory.ts': 'triage 队列的写出口（时机规则不同，不合并）',
      'main/controller/externalOps.ts': '外部消息队列的写出口（时机规则不同，不合并）',
      'main/controller/terminalAttach.ts': '登录流程与资源中断要发按键，不是消息',
      'main/controller/sessionIo.ts': '用户在终端里打字',
      'main/project/trustTerminal.ts': '应答目录信任提示的按键'
    }
  },
  {
    name: '自己拼写入终端的消息',
    pattern: /\bwrapInput\(/,
    allowed: {
      'main/project/triageBridge.ts': '定义处；triage 队列',
      'main/project/taskReview.ts': '注入队列',
      'main/external/externalMessageService.ts': '外部消息队列'
    }
  },
  {
    name: '自己决定立即写出 / 唤醒 / 落盘',
    pattern: /\b(immediate|durable|managed|wake|persist):\s*(true|false|urgent)\b/,
    allowed: {
      'main/project/delivery.ts': '类别定义',
      'main/controller/userInput.ts': '查询队列里的用户消息（keys({ immediateOnly })），不是投递开关',
      'main/controller/injection.ts': '重启补送：原样带回落盘条目里的字段',
      'main/project/taskReview.ts': '落盘条目里记下是不是用户消息',
      'main/project/noticeReplay.ts': '重启补送的判断：返回这条要不要唤醒（只在补送时用，不是投递开关，TK-735）'
    }
  },
  {
    name: '手写消息前缀',
    pattern: /['`]\[(flagship-event\]|input #\$\{)/,
    allowed: { 'shared/messagePrefix.ts': '唯一一份' }
  }
]

describe.each(RULES)('消息投递守护：$name', ({ pattern, allowed }) => {
  it('只出现在登记过的文件里', () => {
    expect(files.filter((f) => pattern.test(f.code) && allowed[f.path] === undefined).map((f) => f.path)).toEqual([])
  })
})
