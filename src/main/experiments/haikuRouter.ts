import { buildState, JevError, type RouteContext, type RouteInput, type RouteAnswer, type Router } from './jevRouter'

/**
 * Haiku 路由器（TK-443）：用本机 `claude -p --model haiku` 回答与 Jev 同一道题，沿用用户现有的登录，不需要新 key。
 * - 在空临时目录里跑、不加载任何项目配置 / 插件 / MCP / 工具、不落盘会话，只用一段自带的系统提示词；
 * - 用 `--json-schema` 把答案限定为会话名枚举，取 `structured_output.recipient`；
 * - 费用取 json 里的 `total_cost_usd`（含 prompt cache 创建）；用量 = input + cache 创建 + cache 读取。
 */

export const HAIKU_MODEL = 'haiku'
const TIMEOUT_MS = 90_000

/** 与 Jev 的 recipient 题语义对齐（见 buildQuestions）：同样的上下文、同样的「拿不准选 architect」。 */
export const HAIKU_SYSTEM_PROMPT =
  'You are a message router for a team of Claude sessions. Given the user_message, the recent_messages (with the sessions they were routed to), the sessions with their duties and the open_tasks on the task board, choose the single session that should receive the user_message. Choose the session whose duty fits it best; when unsure, choose the architect session. Use recent_messages for context and open_tasks to see whether the message refers to a task on the board. Answer only with the required JSON.'

/** 让 claude 只返回会话名枚举；roster 为空时不约束（调用方应保证非空）。 */
export function haikuSchema(roster: RouteContext['roster']): string {
  return JSON.stringify({ type: 'object', properties: { recipient: { type: 'string', enum: roster.map((r) => r.name) } }, required: ['recipient'], additionalProperties: false })
}

export function haikuPrompt(input: Pick<RouteInput, 'text'>, ctx: RouteContext): string {
  return `${JSON.stringify(buildState(input, ctx))}\n\nWhich session should receive the user_message? Reply with the JSON {"recipient": "<session name>"}.`
}

export type HaikuExec = (
  cmd: string,
  args: string[],
  opts: { cwd?: string; env: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }
) => Promise<{ stdout: string; stderr: string; code: number }>

export interface HaikuRouterDeps {
  exec: HaikuExec
  binary: string
  /** 空目录（避免读到项目的 CLAUDE.md / 设置） */
  cwd: string
  env: Record<string, string>
  model?: string
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** 解析 `claude -p --output-format json` 的输出；答案不在名单里 / 结构不符都抛错（不计入统计，只算错误）。 */
export function parseHaikuOutput(stdout: string, roster: RouteContext['roster']): RouteAnswer {
  let body: unknown
  try {
    body = JSON.parse(stdout)
  } catch {
    throw new JevError('Haiku 输出不是 JSON')
  }
  if (!isRecord(body)) throw new JevError('Haiku 输出结构不符')
  if (body.is_error === true) throw new JevError('Haiku 返回错误')
  const out = body.structured_output
  let recipient: unknown = isRecord(out) ? out.recipient : undefined
  if (typeof recipient !== 'string' && typeof body.result === 'string') {
    try {
      const r: unknown = JSON.parse(body.result)
      recipient = isRecord(r) ? r.recipient : undefined
    } catch {
      /* 落到下面的统一报错 */
    }
  }
  if (typeof recipient !== 'string' || !roster.some((r) => r.name === recipient)) throw new JevError('Haiku 没有返回名单内的会话名')
  const usage = isRecord(body.usage) ? body.usage : {}
  return {
    recipient,
    inputTokens: num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens),
    costUsd: num(body.total_cost_usd)
  }
}

export function createHaikuRouter(deps: HaikuRouterDeps): Router {
  return {
    id: 'haiku',
    async route(input, ctx, signal) {
      if (signal?.aborted) throw new JevError('已取消')
      const args = [
        '-p',
        '--model',
        deps.model ?? HAIKU_MODEL,
        '--output-format',
        'json',
        '--no-session-persistence',
        '--tools',
        '',
        '--system-prompt',
        HAIKU_SYSTEM_PROMPT,
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--json-schema',
        haikuSchema(ctx.roster),
        '--',
        haikuPrompt(input, ctx)
      ]
      const r = await deps.exec(deps.binary, args, { cwd: deps.cwd, env: deps.env, timeoutMs: TIMEOUT_MS, ...(signal ? { signal } : {}) })
      if (signal?.aborted) throw new JevError('已取消')
      // 错误信息不带参数（提示词里有用户输入原文）
      if (r.code !== 0) throw new JevError(`claude 退出码 ${r.code}：${(r.stderr.trim().split('\n')[0] ?? '').slice(0, 120)}`)
      return parseHaikuOutput(r.stdout, ctx.roster)
    }
  }
}
