import { appendForm, assembleAnswer, DISCUSSION_LOG_HEADING, entryFormKey, parseForm, pendingQuestionCount, questionComments, QUESTION_FORM_KEY, type Phase } from '@flagship/board-core'
import type { MemoryView } from '@shared/ipc'
import type { ResourcePendingCard, ResourceSnapshot } from '@shared/resources'
import { emptyChat, type ChatState } from '@shared/setupChat'
import { emptyDraft, type SetupDraft } from '@shared/setupDraft'
import type { Discussion, FlagshipEvent, ProjectConfig, SessionRuntime, Task } from '@shared/types'
import { formatDemoMinute } from './clock'
import type { DemoAct, DemoBeat, DemoChange, DemoScript, DemoStep, DemoUi } from './types'

interface DiscussionSource {
  meta: Omit<Discussion, 'body' | 'pendingQuestions'>
  topic: string
  entries: Array<{ at: string; author: string; body: string }>
}

/** 某一时刻的全部数据。 */
export interface DemoWorld {
  now: string
  project: ProjectConfig | null
  sessions: SessionRuntime[]
  events: FlagshipEvent[]
  discussions: Discussion[]
  tasks: Task[]
  phases: Phase[]
  /** 角色 → memory */
  memories: Record<string, MemoryView>
  resources: { pending: ResourcePendingCard[]; snapshot: ResourceSnapshot }
  attachments: Record<string, string>
  setup: { repo: string; chat: ChatState; draft: SetupDraft }
}

/** 画面上要呈现的一拍：数据 + 界面位置 + 这一拍自己的动作。 */
export interface DemoFrame {
  /** 从 1 开始；0 = 开场前 */
  step: number
  /** 「幕-步」编号；开场前为空 */
  code: string
  beat: number
  world: DemoWorld
  ui: DemoUi
  action: Pick<DemoBeat, 'typing' | 'click' | 'highlight' | 'scrollTo' | 'holdMs'>
}

export interface FlatStep {
  /** 从 1 开始 */
  n: number
  /** 「幕-步」编号，如 2-3 = 第 2 幕第 3 步；观众和作者都用它指某一步 */
  code: string
  act: DemoAct
  actIndex: number
  step: DemoStep
}

export const flattenSteps = (script: DemoScript): FlatStep[] => script.acts.flatMap((act, actIndex) => act.steps.map((step, i) => ({ act, actIndex, step, code: `${actIndex + 1}-${i + 1}` }))).map((s, i) => ({ ...s, n: i + 1 }))

/** 网址里的 step：「幕-步」编号（2-3）或总序号（11）；不存在返回 undefined。 */
export const findStep = (steps: FlatStep[], text: string | null): FlatStep | undefined => steps.find((s) => s.code === text || String(s.n) === text)

interface Draft extends Omit<DemoWorld, 'discussions'> {
  discussions: DiscussionSource[]
}

const INITIAL_UI: DemoUi = { view: 'empty', detail: null, pinned: false }

function upsert<T extends { id: string }>(list: T[], id: string, create: () => T, set: object): T[] {
  const cur = list.find((x) => x.id === id)
  return cur ? list.map((x) => (x === cur ? { ...x, ...set } : x)) : [...list, { ...create(), ...set }]
}

const idNumber = (id: string): number => Number(/\d+$/.exec(id)?.[0] ?? 0)

/** 最近一张表单的位置与题目。 */
function lastForm(d: DiscussionSource): { key: string; questions: NonNullable<ReturnType<typeof parseForm>> } {
  for (let i = d.entries.length - 1; i >= 0; i--) {
    const questions = parseForm(d.entries[i]?.body ?? '')
    if (questions) return { key: entryFormKey(i), questions }
  }
  const questions = parseForm(d.topic)
  if (questions) return { key: QUESTION_FORM_KEY, questions }
  throw new Error(`${d.meta.id} 里没有可以回答的表单`)
}

const sessionOf = (project: ProjectConfig, c: ProjectConfig['sessions'][number]): SessionRuntime =>
  ({ ...c, name: `${project.slug}-${c.role}`, cwd: c.cwd === 'repo' ? project.repoPath : `${project.worktreeRoot}/${c.role}`, status: 'offline', envOk: true }) as SessionRuntime

function applyChange(w: Draft, c: DemoChange): Draft {
  const at = w.now
  switch (c.op) {
    case 'project':
      return { ...w, project: c.project, sessions: c.project ? c.project.sessions.map((s) => sessionOf(c.project as ProjectConfig, s)) : [] }
    case 'session':
      if (!w.sessions.some((s) => s.role === c.role)) throw new Error(`项目里没有会话 ${c.role}`)
      return { ...w, sessions: w.sessions.map((s) => (s.role === c.role ? { ...s, ...c.set } : s)) }
    case 'memory':
      return { ...w, memories: { ...w.memories, [c.role]: { updatedAt: at, ...c.set, version: String(Number(w.memories[c.role]?.version ?? 0) + 1) } } }
    case 'resource':
      return { ...w, resources: { ...w.resources, ...c.set } }
    case 'event': {
      const event: FlagshipEvent = { ts: at, ...c.event, seq: w.events.length + 1 }
      if (event.inputSeq === -1) {
        const input = w.events.findLast((e) => e.kind === 'user_input')
        if (!input) throw new Error('前面还没有用户输入，inputSeq 不能写 -1')
        event.inputSeq = input.seq
      }
      return { ...w, events: [...w.events, event] }
    }
    case 'discussion': {
      const { topic, ...set } = c.set
      const cur = w.discussions.find((d) => d.meta.id === c.id)
      const next: DiscussionSource = {
        meta: { ...(cur?.meta ?? { id: c.id, title: c.id, status: 'discussing', createdBy: 'architect', subscribers: [], linkedDocs: [], createdAt: at }), ...set, updatedAt: at } as DiscussionSource['meta'],
        topic: topic ?? cur?.topic ?? '',
        entries: cur?.entries ?? []
      }
      return { ...w, discussions: cur ? w.discussions.map((d) => (d === cur ? next : d)) : [...w.discussions, next] }
    }
    case 'reply': {
      const cur = w.discussions.find((d) => d.meta.id === c.id)
      if (!cur) throw new Error(`还没有讨论 ${c.id}`)
      let body = c.body
      if (c.answers) {
        const form = lastForm(cur)
        body = assembleAnswer(form.key, form.questions, c.answers, c.body)
      } else if (c.questions) body = appendForm(c.body, c.questions)
      const next: DiscussionSource = { ...cur, meta: { ...cur.meta, ...(c.status ? { status: c.status } : {}), updatedAt: at }, entries: [...cur.entries, { at: formatDemoMinute(at), author: c.author, body }] }
      return { ...w, discussions: w.discussions.map((d) => (d === cur ? next : d)) }
    }
    case 'task':
      return { ...w, tasks: upsert<Task>(w.tasks, c.id, () => ({ id: c.id, title: c.id, status: 'todo', priority: 'P1', createdBy: 'architect', createdAt: at, updatedAt: at, body: '' }), { updatedAt: at, ...c.set }) }
    case 'phase':
      return { ...w, phases: upsert<Phase>(w.phases, c.id, () => ({ id: c.id, title: c.id, status: 'planned', order: idNumber(c.id), createdAt: at, updatedAt: at, goal: '' }), { updatedAt: at, ...c.set }) }
    case 'setup': {
      const { repo, ...chat } = c.set
      return { ...w, setup: { ...w.setup, repo: repo ?? w.setup.repo, chat: { ...w.setup.chat, ...chat } } }
    }
    case 'say':
      return { ...w, setup: { ...w.setup, chat: { ...w.setup.chat, messages: [...w.setup.chat.messages, { id: `m${w.setup.chat.messages.length + 1}`, role: c.role, text: c.text }] } } }
    case 'draft': {
      const { settings, ...rest } = c.set
      const d = w.setup.draft
      return { ...w, setup: { ...w.setup, draft: { ...d, ...rest, settings: { ...d.settings, ...settings }, rev: d.rev + 1 } } }
    }
  }
}

function finishDiscussion(d: DiscussionSource): Discussion {
  const log = d.entries.map((e) => `### ${e.at} · ${e.author}\n\n${e.body.trim()}\n`).join('\n')
  const body = `${d.topic.trim()}\n\n${DISCUSSION_LOG_HEADING}\n\n${log}`
  return { ...d.meta, body, pendingQuestions: pendingQuestionCount(questionComments(body)) }
}

/** 从头推算到第 step 步第 beat 拍（都从 1 开始；beat 缺省 = 该步最后一拍）。step=0 是开场前的空状态。 */
export function frameAt(script: DemoScript, step: number, beat?: number): DemoFrame {
  const steps = flattenSteps(script)
  if (!Number.isInteger(step) || step < 0 || step > steps.length) throw new Error(`没有第 ${step} 步（共 ${steps.length} 步）`)
  let w: Draft = { now: script.startAt, project: null, sessions: [], events: [], discussions: [], tasks: [], phases: [], memories: {}, resources: { pending: [], snapshot: { resources: [], states: [], requests: [], history: [] } }, attachments: script.attachments ?? {}, setup: { repo: '', chat: emptyChat(), draft: emptyDraft() } }
  let ui = INITIAL_UI
  let last: DemoBeat = {}
  let lastBeat = 0
  for (const { n, code, step: s } of steps.slice(0, step)) {
    const count = n === step && beat !== undefined ? beat : s.beats.length
    if (count < 1 || count > s.beats.length) throw new Error(`${code} 没有第 ${count} 拍`)
    for (const b of s.beats.slice(0, count)) {
      w = { ...w, now: b.at ?? w.now }
      try {
        w = (b.changes ?? []).reduce(applyChange, w)
      } catch (e) {
        throw new Error(`${code}「${s.title}」：${e instanceof Error ? e.message : String(e)}`, { cause: e })
      }
      ui = { ...ui, ...b.ui }
      last = b
    }
    lastBeat = count
  }
  const { typing, click, highlight, scrollTo, holdMs } = last
  return { step, code: steps[step - 1]?.code ?? '', beat: lastBeat, world: { ...w, discussions: w.discussions.map(finishDiscussion) }, ui, action: { ...(typing ? { typing } : {}), ...(click ? { click } : {}), ...(highlight ? { highlight } : {}), ...(scrollTo ? { scrollTo } : {}), ...(holdMs !== undefined ? { holdMs } : {}) } }
}

/** 构建时检查：每一步每一拍都能推算出来，时间带时区且不倒流。 */
export function checkScript(script: DemoScript): { acts: number; steps: number } {
  const steps = flattenSteps(script)
  if (steps.length === 0) throw new Error('剧本里没有任何一步')
  let prev = ''
  const time = (at: string, where: string, canGoBack = false): void => {
    if (!/(Z|[+-]\d{2}:\d{2})$/.test(at) || Number.isNaN(Date.parse(at))) throw new Error(`${where}的时间「${at}」不是带时区的 ISO 时间`)
    if (!canGoBack && prev !== '' && Date.parse(at) < Date.parse(prev)) throw new Error(`${where}的时间「${at}」早于前面的「${prev}」`)
    prev = at
  }
  time(script.startAt, '开场')
  for (const { n, code, step } of steps) {
    if (step.beats.length === 0) throw new Error(`${code}「${step.title}」没有任何一拍`)
    step.beats.forEach((b, i) => {
      if (b.at !== undefined) time(b.at, `${code} 第 ${i + 1} 拍`, step.flashback === true && i === 0)
      const f = frameAt(script, n, i + 1)
      if (f.ui.view === 'project' && f.world.project === null) throw new Error(`${code} 第 ${i + 1} 拍要显示项目界面，但还没有项目`)
    })
  }
  return { acts: script.acts.length, steps: steps.length }
}
