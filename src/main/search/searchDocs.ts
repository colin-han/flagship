import { IN_MAIN_LABEL, unmergedToMain } from '@flagship/board-core'
import { pinyin } from 'pinyin-pro'
import type { Discussion, Phase, Scheduler, SessionConfig, SessionRuntime, Task } from '../../shared/types'
import type { MonitorView } from '../../shared/monitor'
import type { SearchDoc, SearchHistoryEntry } from '../../shared/search'
import { terminalRef } from '../../shared/search'
import { sessionLabel } from '../../shared/workerIdentity'
import { DISCUSSION_KIND_LABEL, discussionKindOf, PHASE_STATUS_LABEL, REVIEW_STATUS_LABEL } from '@flagship/board-core'
import { WAITING_LABEL, type TaskWait } from '../../shared/taskWait'
import { splitSchedulerBody } from '../../shared/scheduler'

/**
 * ⌘P 全局搜索（TK-320）：把看板与会话整理成 SearchDoc。名字 / 标题附拼音首字母（pinyin-pro），结果缓存，
 * 同一段文本只算一次；正文与历史记录拆分为 内容 / 历史记录 两档。
 */

const TASK_STATUS_TEXT: Record<Task['status'], string> = { todo: '待派单', in_progress: '执行中', review: '待合并', rejected: '被打回', blocked: '等待中', merged: '待发布', released: '已发布', done: '已完成', cancelled: '已取消' }
const DISCUSSION_STATUS_TEXT: Record<Discussion['status'], string> = { discussing: '讨论中', 'needs-user': '等你回答', answered: '已回答', settled: '已定论', closed: '已关闭' }
const SESSION_STATUS_TEXT: Partial<Record<SessionRuntime['status'], string>> = { busy: '忙碌', idle: '空闲', waiting: '等待', starting: '启动中', offline: '离线', dormant: '休眠', failed: '失败' }
const DONE_TASK = new Set<Task['status']>(['merged', 'released', 'done', 'cancelled'])
const PREVIEW_CHARS = 600

const initialsCache = new Map<string, string>()

/** 拼音首字母（小写）：汉字取声母首字母，其余字符原样；结果缓存。 */
export function initialsOf(text: string): string {
  let v = initialsCache.get(text)
  if (v === undefined) {
    v = pinyin(text, { pattern: 'first', toneType: 'none', type: 'array' }).join('').toLowerCase()
    if (initialsCache.size > 5000) initialsCache.clear()
    initialsCache.set(text, v)
  }
  return v
}

const mmdd = (date: string): string => date.slice(5, 10)

/** 任务正文拆分：`## 进展记录` 之前为内容；之后按 `- YYYY-MM-DD HH:MM · 谁：` 拆成历史记录。 */
export function splitTaskBody(body: string): { content: string; history: SearchHistoryEntry[] } {
  const at = body.indexOf('## 进展记录')
  if (at < 0) return { content: body.trim(), history: [] }
  const content = body.slice(0, at).trim()
  const log = body.slice(at + '## 进展记录'.length)
  const history: SearchHistoryEntry[] = []
  const re = /^- (\d{4}-\d{2}-\d{2}) \d{2}:\d{2} · /gm
  const marks: Array<{ index: number; date: string }> = []
  for (let m = re.exec(log); m !== null; m = re.exec(log)) marks.push({ index: m.index, date: m[1] })
  marks.forEach((mk, i) => {
    const text = log.slice(mk.index + 2, i + 1 < marks.length ? marks[i + 1].index : undefined).trim()
    history.push({ label: `进展记录 · ${mmdd(mk.date)}`, text })
  })
  return { content, history }
}

/** 讨论正文拆分：`## 讨论记录` 之前为问题陈述；之后按 `### YYYY-MM-DD HH:MM · 谁` 拆成讨论回复。 */
export function splitDiscussionBody(body: string): { content: string; history: SearchHistoryEntry[] } {
  const at = body.indexOf('## 讨论记录')
  const content = (at < 0 ? body : body.slice(0, at)).replace(/<!--[\s\S]*?-->/g, '').trim()
  if (at < 0) return { content, history: [] }
  const parts = body.slice(at).split(/^### /m).slice(1)
  const history = parts.map((p) => {
    const date = /^(\d{4}-\d{2}-\d{2})/.exec(p)?.[1]
    return { label: `讨论回复${date ? ` · ${mmdd(date)}` : ''}`, text: p.replace(/<!--[\s\S]*?-->/g, '').trim() }
  })
  return { content, history }
}

const preview = (text: string | undefined): string | undefined => {
  // 去掉 HTML 注释与标题井号，预览栏只看文字
  const t = text?.replace(/<!--[\s\S]*?-->/g, '').replace(/^#{1,6}\s+/gm, '').trim()
  return t ? t.slice(0, PREVIEW_CHARS) : undefined
}

/** 会话名 → 对外标签（W-n（显示名）/ 角色名）。 */
export type Labeler = (sessionName: string) => string

export function taskDoc(t: Task, label: Labeler, all: readonly Task[] = [], wait?: TaskWait): SearchDoc {
  const parent = t.parentId === undefined ? undefined : all.find((x) => x.id === t.parentId)
  const { content, history } = splitTaskBody(t.body)
  const comments = (t.comments ?? []).map((c) => ({ label: `留言 · ${mmdd(c.at)}`, text: `${c.author}：${c.body}` }))
  return {
    kind: 'task',
    ...(t.parentId === undefined ? {} : { parentKey: t.parentId }),
    key: t.id,
    label: t.id,
    num: Number(t.id.slice(3)),
    title: t.title,
    titleInitials: initialsOf(t.title),
    content,
    contentLabel: '正文',
    history: [...history, ...comments],
    done: DONE_TASK.has(t.status),
    updatedAt: t.updatedAt,
    meta: [`状态：${unmergedToMain(t, all) ? IN_MAIN_LABEL : wait ? `${WAITING_LABEL} · ${wait.text}` : TASK_STATUS_TEXT[t.status]}`, ...(parent ? [`主任务：${parent.id} ${parent.title}`] : []), ...(t.assignee ? [`负责人：${label(t.assignee)}`] : []), ...(t.phase ? [`阶段：${t.phase}`] : []), `优先级：${t.priority}`],
    ...(preview(content) ? { preview: preview(content) } : {}),
    actions: [{ type: 'detail', label: '打开详情', target: t.id }],
    refs: [t.id]
  }
}

export function discussionDoc(d: Discussion): SearchDoc {
  const { content, history } = splitDiscussionBody(d.body)
  return {
    kind: 'discussion',
    key: d.id,
    label: d.id,
    num: Number(d.id.slice(2)),
    title: d.title,
    titleInitials: initialsOf(d.title),
    content,
    contentLabel: '问题陈述',
    history,
    done: d.status === 'settled' || d.status === 'closed',
    updatedAt: d.updatedAt,
    meta: [`状态：${(d.review ? REVIEW_STATUS_LABEL : DISCUSSION_STATUS_TEXT)[d.status]}`, ...(d.review ? [`类别：${DISCUSSION_KIND_LABEL[discussionKindOf(d)]}`] : []), `发起：${d.createdBy}`],
    ...(preview(content) ? { preview: preview(content) } : {}),
    actions: [{ type: 'detail', label: '打开详情', target: d.id }],
    refs: [d.id]
  }
}

export function phaseDoc(p: Phase): SearchDoc {
  return {
    kind: 'phase',
    key: p.id,
    label: p.id,
    num: Number(p.id.slice(2)),
    name: p.title,
    nameInitials: initialsOf(p.title),
    done: p.status === 'done' || p.status === 'archived',
    ...(p.doneAt || p.startedAt ? { updatedAt: p.doneAt ?? p.startedAt } : {}),
    meta: [`状态：${PHASE_STATUS_LABEL[p.status]}`, ...(p.targetDate ? [`目标日期：${p.targetDate}`] : [])],
    ...(preview(p.goal) ? { preview: preview(p.goal) } : {}),
    actions: [{ type: 'detail', label: 'Roadmap 中定位', target: p.id }],
    refs: [p.id]
  }
}

export function schedulerDoc(s: Scheduler): SearchDoc {
  const content = [s.task.title, splitSchedulerBody(s.body).template].filter((x) => x.trim() !== '').join('\n')
  return {
    kind: 'scheduler',
    key: s.id,
    label: s.id,
    num: Number(s.id.slice(2)),
    name: s.name,
    nameInitials: initialsOf(s.name),
    title: s.title,
    titleInitials: initialsOf(s.title),
    content,
    contentLabel: '模板',
    done: s.archived === true,
    updatedAt: s.updatedAt,
    meta: [`状态：${s.archived ? '已归档' : s.enabled ? '启用' : '停用'}`, `cron：${s.cron}${s.tz ? `（${s.tz}）` : ''}`, ...(s.nextRunAt && s.enabled && !s.archived ? [`下次触发：${s.nextRunAt.slice(0, 16).replace('T', ' ')}`] : [])],
    ...(preview(`${s.title}\n\n${content}`) ? { preview: preview(`${s.title}\n\n${content}`) } : {}),
    actions: [{ type: 'detail', label: '打开设置', target: s.id }],
    refs: [s.id]
  }
}

export function monitorDoc(m: MonitorView, instructions: string | undefined): SearchDoc {
  const name = m.config.displayName ?? m.name
  return {
    kind: 'monitor',
    key: m.name,
    label: m.config.monitorId === undefined ? m.name : `M-${m.config.monitorId}`,
    ...(m.config.monitorId === undefined ? {} : { num: m.config.monitorId }),
    name,
    nameInitials: initialsOf(name),
    ...(instructions ? { content: instructions, contentLabel: '处理要求' } : {}),
    done: m.config.archived === true,
    updatedAt: m.config.updatedAt,
    meta: [`状态：${m.summary}`, `会话：${m.sessionName}`],
    ...(preview(instructions) ? { preview: preview(instructions) } : {}),
    actions: [
      { type: 'terminal', label: '打开终端', target: m.sessionName },
      { type: 'detail', label: '打开设置', target: `monitor:${m.name}` }
    ],
    refs: [`monitor:${m.name}`, terminalRef(m.sessionName)]
  }
}

export function agentDoc(sc: SessionConfig, sessionName: string, runtime: SessionRuntime | undefined): SearchDoc {
  const name = sc.displayName ?? sc.role
  const status = runtime ? (SESSION_STATUS_TEXT[runtime.status] ?? runtime.status) : '离线'
  return {
    kind: 'agent',
    key: sessionName,
    label: sc.workerId === undefined ? sc.role : `W-${sc.workerId}`,
    ...(sc.workerId === undefined ? {} : { num: sc.workerId }),
    name: sc.workerId === undefined ? name : `${name} ${sc.role}`,
    nameInitials: initialsOf(name),
    done: false,
    meta: [`标签：${sessionLabel(sc)}`, `状态：${status}`, `角色：${sc.role}`, `模型：${runtime?.model ?? sc.model}`, `会话：${sessionName}`],
    actions: [
      { type: 'terminal', label: '打开终端', target: sessionName },
      { type: 'detail', label: '打开设置', target: `session:${sessionName}` }
    ],
    refs: [`session:${sessionName}`, terminalRef(sessionName)]
  }
}

/**
 * 已绑定仓库文件的讨论（D-74）：⌘P 的「文档」一类。路径是「名字」，可按路径命中；标题、主题内容照常可搜；
 * 打开即该讨论的详情面板。
 */
export function boundDiscussionDoc(d: Discussion): SearchDoc {
  const { content } = splitDiscussionBody(d.body)
  const path = d.repoPath ?? ''
  const state = [d.repoDraft ? '草稿，未入库' : '', d.status === 'settled' ? '已定论' : d.status === 'closed' ? '已关闭' : ''].filter(Boolean).join('，')
  return {
    kind: 'doc',
    key: d.id,
    label: d.id,
    num: Number(d.id.slice(2)),
    name: path,
    nameInitials: initialsOf(path),
    title: d.title,
    titleInitials: initialsOf(d.title),
    content,
    contentLabel: '主题',
    done: false,
    updatedAt: d.updatedAt,
    meta: [`路径：${path}`, ...(state ? [`状态：${state}`] : [])],
    ...(preview(content) ? { preview: preview(content) } : {}),
    actions: [{ type: 'detail', label: '打开讨论', target: d.id }],
    // 最近访问按讨论号归到「讨论」那一条，这里不重复
    refs: []
  }
}
