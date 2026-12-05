import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 只看会话消失前后这段时间内的 retire 行，避免把旧记录算进来 */
export const RETIRE_WINDOW_MS = 10 * 60_000
const TAIL_BYTES = 256 * 1024

/** 守护进程回收（`bg retire`）一个会话的记录。 */
export interface DaemonRetire {
  /** 日志里的回收原因原文（如 `idle-prompt, idle 8m [low memory]`） */
  reason: string
  /** 因内存不足提前回收（不论空闲了多久） */
  lowMemory: boolean
}

/**
 * 在 daemon.log 文本里找某个会话最近的 `bg retire <id前缀>: …` 行（TK-165）。
 * ids 为该会话已知的 id（sessionId / bgId），按日志里的短 id 前缀匹配；只认时间在 [now - windowMs, now + 1 分钟] 内的行，取最近的一条。
 */
export function findRetire(log: string, ids: readonly string[], now: number, windowMs: number = RETIRE_WINDOW_MS): DaemonRetire | undefined {
  const known = ids.filter((i) => i !== '')
  if (known.length === 0) return undefined
  let best: { at: number; retire: DaemonRetire } | undefined
  for (const line of log.split('\n')) {
    const m = /^\[([^\]]+)\] \[bg\] bg retire (\S+?): (.*)$/.exec(line)
    if (!m) continue
    const at = Date.parse(m[1])
    if (Number.isNaN(at) || at < now - windowMs || at > now + 60_000) continue
    const short = m[2]
    if (!known.some((id) => id.startsWith(short) || short.startsWith(id.slice(0, 8)))) continue
    if (!best || at >= best.at) best = { at, retire: { reason: m[3].trim(), lowMemory: m[3].includes('[low memory]') } }
  }
  return best?.retire
}

/** 守护进程报告一个后台会话启动即崩溃（`bg settled <id> (crashed): <原因>`）的记录。 */
export interface DaemonCrash {
  /** 日志里的崩溃原因原文（已去掉控制字符） */
  reason: string
  /** 原因是“要恢复的 claude 会话（对话记录）不存在”：--resume 一个没有对话的 sessionId 会反复失败，应改为新会话 */
  staleResume: boolean
}

const STALE_RESUME_RE = /No conversation found|source session\b.*\bnot found/i

/**
 * 在 daemon.log 文本里找某个后台会话最近的 `bg settled <id前缀> (crashed): …` 行。
 * 判定会话“启动后无 pid”时用它取回真实报错；规则同 findRetire（按 id 前缀匹配、只认时间窗内的行、取最近一条）。
 */
export function findCrash(log: string, ids: readonly string[], now: number, windowMs: number = RETIRE_WINDOW_MS): DaemonCrash | undefined {
  const known = ids.filter((i) => i !== '')
  if (known.length === 0) return undefined
  let best: { at: number; crash: DaemonCrash } | undefined
  for (const line of log.split('\n')) {
    const m = /^\[([^\]]+)\] \[bg\] bg settled (\S+?) \(crashed\): (.*)$/.exec(line)
    if (!m) continue
    const at = Date.parse(m[1])
    if (Number.isNaN(at) || at < now - windowMs || at > now + 60_000) continue
    const short = m[2]
    if (!known.some((id) => id.startsWith(short) || short.startsWith(id.slice(0, 8)))) continue
    // 守护进程日志里原因后面可能带控制字符（如 \u000f）和字面量的 \u000f 转义，一并清掉
    const reason = m[3].replace(/\\u[0-9a-fA-F]{4}/g, '').replace(/\p{Cc}/gu, '').trim()
    if (!best || at >= best.at) best = { at, crash: { reason, staleResume: STALE_RESUME_RE.test(reason) } }
  }
  return best?.crash
}

/** 读取 ~/.claude/daemon.log 的末尾；读不到返回 undefined。 */
export async function readDaemonLogTail(file: string = join(homedir(), '.claude', 'daemon.log')): Promise<string | undefined> {
  try {
    const fh = await open(file, 'r')
    try {
      const { size } = await fh.stat()
      const len = Math.min(size, TAIL_BYTES)
      const buf = Buffer.alloc(len)
      await fh.read(buf, 0, len, size - len)
      return buf.toString('utf8')
    } finally {
      await fh.close()
    }
  } catch {
    return undefined
  }
}
