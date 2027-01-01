import { annotateQuestionComments, DISCUSSION_KIND_LABEL, discussionKindOf, renderFormBlock } from '@flagship/board-core'
import type { WorkspaceBoard } from './board'
import { parseCreateArgs, parseIdArgs, parseListArgs, parseReplyArgs, parseUpdateTopicArgs } from './params'

// discussion_* 模型工具（D-108 M1）：参数 schema 用 DSH defineTool 的写法；执行体是纯函数，单测直接调用。

/** DSH defineTool 的参数 schema（只用到的子集）。 */
export type ParamSpec =
  | { type: 'string'; required?: boolean; description?: string; enum?: readonly string[] }
  | { type: 'boolean'; required?: boolean; description?: string }
  | { type: 'integer'; required?: boolean; description?: string }
  | { type: 'array'; required?: boolean; description?: string; items: ParamSpec }
  | { type: 'object'; required?: boolean; description?: string; additionalProperties?: boolean; properties: Record<string, ParamSpec> }

export interface ToolCall {
  board: WorkspaceBoard
  /** 调用方会话 id（作为讨论记录里的作者与订阅者） */
  session: string
  /** 会话最近操作过的话题（ask_user_question 续在这里），工具每次操作话题后调用 */
  touch: (discussionId: string) => Promise<void>
}

export interface BoardTool {
  name: string
  description: string
  parameters: Record<string, ParamSpec>
  run(call: ToolCall, args: unknown): Promise<string>
}

const QUESTIONS_SPEC: ParamSpec = {
  type: 'array',
  description: '结构化选择题（tab 里渲染成可点选的表单；默认全部题必答，可以不答的标 optional: true）。有选择题时用它，不要只写“回复编号”',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true, description: '题号，如 q1' },
      prompt: { type: 'string', required: true, description: '题干' },
      type: { type: 'string', required: true, enum: ['single', 'multi', 'text'], description: 'single 单选 / multi 多选 / text 文本' },
      options: { type: 'array', items: { type: 'string' }, description: 'single / multi 必填，至少 2 项' },
      recommended: { type: 'array', items: { type: 'integer' }, description: '建议答案的下标（从 0 起）' },
      allowOther: { type: 'boolean', description: '是否附“其他”自由输入，默认 true' },
      optional: { type: 'boolean', description: '选填题标 true；默认必答' }
    }
  }
}

const STATUS_SPEC: ParamSpec = { type: 'string', enum: ['needs-user', 'answered', 'discussing', 'settled', 'closed'] }

const QUICK_HELP = '标记为「确认」类：一次性、独立、一张表单问完、答完不再追问；定论后归档。拿不准不要标。之后你再发带问题的提问评论、或用户在答复之外追加文字，会自动升级为普通「讨论」'

const kindLabel = (d: Parameters<typeof discussionKindOf>[0]): string => DISCUSSION_KIND_LABEL[discussionKindOf(d)]

export const BOARD_TOOLS: readonly BoardTool[] = [
  {
    name: 'discussion_create',
    description:
      '创建话题（当前 workspace 的话题区，用户在右侧栏「话题」tab 里看到）：body 是正文，只写核心内容（md），不要夹带待回答的选择题；需要用户回答的选择题放进 questions，会另起一条「提问评论」（有 questions 时状态为 needs-user）。正文以后用 discussion_update_topic 更新',
    parameters: {
      title: { type: 'string', required: true },
      body: { type: 'string', required: true, description: '正文（md）' },
      needsUser: { type: 'boolean', required: true, description: '是否需要用户参与' },
      questions: QUESTIONS_SPEC,
      quick: { type: 'boolean', description: QUICK_HELP }
    },
    async run(call, input) {
      const a = parseCreateArgs(input)
      const d = await call.board.create({ ...a, createdBy: call.session })
      await call.touch(d.id)
      return `已创建话题 ${d.id}（${d.status}，${kindLabel(d)}）`
    }
  },
  {
    name: 'discussion_reply',
    description:
      '回复话题，可同时修改状态。带 questions 时这条回复是一条提问评论（状态变 needs-user）。status="settled"（定论）前正文末尾必须已有非空的 `## 结论` 段，没有则拒绝——先用 discussion_update_topic 写好结论再定论。status="closed"（作废）：话题过时、没有结论时用，body 必须写关闭原因；用户在已关闭的话题里回复会自动重新打开',
    parameters: {
      id: { type: 'string', required: true, description: '话题编号 D-n' },
      body: { type: 'string', required: true },
      status: STATUS_SPEC,
      questions: QUESTIONS_SPEC
    },
    async run(call, input) {
      const a = parseReplyArgs(input)
      const body = a.questions ? `${a.body.trimEnd()}${a.body.trim() === '' ? '' : '\n\n'}${renderFormBlock(a.questions)}` : a.body
      const r = await call.board.reply(a.id, call.session, body, a.status)
      await call.touch(a.id)
      return `已回复话题 ${r.discussion.id}（${r.discussion.status}）`
    }
  },
  {
    name: 'discussion_update_topic',
    description:
      '更新话题的正文（`## 讨论记录` 之前的部分）：用户回答了提问、方案或结论变化后，同一轮里先更新正文；定论前正文必须已经是最终结论（末尾 `## 结论`）。content 是新的正文全文（md），reason 必填；旧版本存为历史，并自动追加一条「已更新正文（v<n>）：<reason>」。不得改动原意或删除用户写的内容',
    parameters: {
      id: { type: 'string', required: true },
      content: { type: 'string', required: true, description: '新的正文全文（不含 `## 讨论记录` 及留言）' },
      reason: { type: 'string', required: true, description: '修改原因，非空' }
    },
    async run(call, input) {
      const a = parseUpdateTopicArgs(input)
      const d = await call.board.updateTopic(a.id, call.session, a.content, a.reason)
      await call.touch(a.id)
      return `已更新话题 ${d.id} 的正文（md，v${d.questionVersion}），并自动追加了说明留言`
    }
  },
  {
    name: 'discussion_get',
    description: '读取话题全文：正文 + 讨论记录；每条提问评论标出已回答 / 未回答并附答案摘要',
    parameters: { id: { type: 'string', required: true } },
    async run(call, input) {
      const { id } = parseIdArgs(input)
      const d = await call.board.get(id)
      await call.touch(id)
      const pending = d.pendingQuestions ? `\n待回答：${d.pendingQuestions} 题` : ''
      return `# ${d.id} ${d.title}\n\n状态：${d.status} 类别：${kindLabel(d)} 发起：${d.createdBy}\n正文版本：v${d.questionVersion ?? 1}${pending}\n订阅：${d.subscribers.join(', ')}\n\n${annotateQuestionComments(d.body)}`
    }
  },
  {
    name: 'discussion_list',
    description: '列出当前 workspace 的话题（每条带类别：确认 / 讨论）；找用户确认前先用它看有没有相关话题',
    parameters: { status: STATUS_SPEC },
    async run(call, input) {
      const { status } = parseListArgs(input)
      const list = await call.board.list(status)
      if (list.length === 0) return '（无话题）'
      return list.map((d) => `- ${d.id} [${d.status}] [${kindLabel(d)}] ${d.title}${d.pendingQuestions ? `（待回答 ${d.pendingQuestions} 题）` : ''}`).join('\n')
    }
  },
  {
    name: 'discussion_subscribe',
    description: '订阅话题：用户之后在这个话题里的回复会送进你的会话',
    parameters: { id: { type: 'string', required: true } },
    async run(call, input) {
      const { id } = parseIdArgs(input)
      const d = await call.board.subscribe(id, call.session)
      await call.touch(id)
      return `已订阅话题 ${d.id}`
    }
  }
]
