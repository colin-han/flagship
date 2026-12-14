/**
 * 帮助面板内容（TK-458，P-8）：「一个项目如何运转」流程图与常见问题。术语表读 glossary.ts（与界面 tooltip 同源）。
 * 文案以 docs/requirements/onboarding.md §3「指导内容」与 §4 为准；改文案只改这里与 glossary.ts。
 * 纯数据 + 纯函数，渲染进程的帮助面板与单测共用。
 */
import { glossaryEntries, type GlossaryKey } from './glossary'

/**
 * 「一个项目如何运转」mermaid 流程图：主入口 → triage → architect 讨论 → 任务 → worker → reviewer 合并 → 发布。
 * 标 `user` 类的节点（黄色）是需要用户操作的地方。
 */
export const PROJECT_FLOW_MERMAID = `flowchart TD
  U["你在主入口描述需求"]:::user --> T["triage 分诊"]
  T --> A["architect 讨论、设计"]
  A -->|"有问题"| Q["你在「讨论」里回答"]:::user
  Q --> A
  A -->|"定论后拆任务"| K["任务（待派单）"]
  K -->|"按难度派给空闲 worker"| W["worker 在独立 worktree 实现"]
  W --> R["reviewer 检查并合并"]
  R -->|"检查失败 / 冲突"| W
  R --> P["待发布"]
  P --> D["你确认发布"]:::user
  classDef user fill:#fde68a,stroke:#b45309,color:#1f2937`

/** 流程图下方的说明：黄色节点是需要你操作的。 */
export const PROJECT_FLOW_NOTE = '黄色节点是需要你操作的：描述需求、回答讨论里的问题、确认发布。其余由团队自动完成，你可以放着不管；任务状态与优先级、难度的含义见下面的术语表。'

export interface FaqItem {
  /** 帮助面板里的锚点（`help:<id>`） */
  id: string
  question: string
  /** 答案：纯文本段落（用空行分段） */
  answer: string
}

export const FAQ: readonly FaqItem[] = [
  {
    id: 'faq-login',
    question: '会话需要登录怎么办？',
    answer:
      '会话需要重新登录时，界面会弹出登录提示（顶部也会出现进度条）：选择要登录的会话，点「登录」，Flagship 会向它的终端输入 /login，登录本身（浏览器授权、选择登录方式）由你在终端里完成。Flagship 不会代填、也不会读取任何凭据。\n\n首次使用前请先在本机安装并登录 claude 命令行。'
  },
  {
    id: 'faq-worker-idle',
    question: 'worker 为什么没动？',
    answer:
      '按下面几项逐个排查：\n\n1. 任务还在「待派单」：app 按任务难度（L1–L5）派给能做的空闲 worker，所有能做的 worker 都忙时要排队；\n2. 运行模式与档位：运行模式决定 H / M / L 各档位能接哪些难度，worker 的档位接不了这个难度就不会被派；\n3. 阶段未开始：任务属于还没开始的阶段，当前阶段之外的任务暂不派单（在 Roadmap 里开始该阶段）；\n4. 任务「挂起」：在等某件事（讨论定论、前置任务），条件满足后自动解除；\n5. 任务「已暂停」：到某个时间之前不做，到点自动回到待派单；\n6. worker 被临时禁用，或会话已休眠 / 出错（左栏能看到状态）。'
  },
  {
    id: 'faq-mobile',
    question: '手机远程是必须的吗？',
    answer: '不是，这是可选功能：需要自备中继地址才能用，没有配对任何手机时不会发出任何请求。不用手机远程可以完全忽略「设置 → 手机远程」。'
  },
  {
    id: 'faq-welcome',
    question: '怎么重新打开欢迎页？',
    answer: '应用菜单「帮助 → 欢迎指南」，或点下面的按钮。'
  }
]

/** 术语表条目对应的帮助面板元素 id（同一锚点可能对应多个条目，按键区分）。 */
export const glossaryElementId = (key: GlossaryKey): string => `help-term-${key}`

/** 锚点（glossary 的 anchor 或 FAQ 的 id）→ 面板里第一个对应元素的 id；找不到返回 undefined。 */
export function elementIdForAnchor(anchor: string): string | undefined {
  const faq = FAQ.find((f) => f.id === anchor)
  if (faq) return `help-${faq.id}`
  const entry = glossaryEntries().find((e) => e.anchor === anchor)
  return entry ? glossaryElementId(entry.key) : undefined
}

export interface HelpSearchResult {
  glossary: Array<ReturnType<typeof glossaryEntries>[number]>
  faq: readonly FaqItem[]
}

/** 搜索：名称 / 解释 / 补充说明（术语）与问题 / 答案（FAQ）里包含关键字（不区分大小写、忽略首尾空白）；空关键字返回全部。 */
export function searchHelp(query: string): HelpSearchResult {
  const q = query.trim().toLowerCase()
  const entries = glossaryEntries()
  if (q === '') return { glossary: entries, faq: FAQ }
  const has = (...texts: Array<string | undefined>): boolean => texts.some((t) => t !== undefined && t.toLowerCase().includes(q))
  return {
    glossary: entries.filter((e) => has(e.term, e.brief, e.detail)),
    faq: FAQ.filter((f) => has(f.question, f.answer))
  }
}
