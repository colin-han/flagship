// Flagship 手机远程页（docs/requirements/mobile.md 第 11 节）：配对 → 取快照（解密）→ 首页 / 项目页 → 发指令。
import { ApiError, fetchSnapshot, sendCommand } from './api.js'
import { importKey } from './crypto.js'
import {
  ACTION_LABEL,
  answerCommand,
  answerTextCommand,
  commandState,
  initialAnswers,
  isFormComplete,
  isOnline,
  messageCommand,
  offlineText,
  parsePairing,
  projectSummary,
  quotaBars,
  sessionActions,
  sessionCommand,
  togglePick
} from './model.js'
import { clearPairing, getPairing, savePairing } from './store.js'

const POLL_MS = 15_000
const FAST_POLL_MS = 4_000 // 有指令在等电脑执行时更快地看结果
const root = document.getElementById('app')

const st = {
  pairing: null,
  key: null,
  snap: null, // 最新快照明文
  seq: -1,
  meta: null, // { receivedAt, now }（中继时钟）
  error: '', // 网络 / 解密 / 配对错误
  loaded: false,
  route: parseRoute(),
  drafts: new Map(), // 表单作答与输入框草稿：key → 值
  confirming: null, // 正在二次确认的会话操作 `${session}:${action}`
  sent: [], // 已发出的指令 { id, label, project }
  sendError: ''
}

// ---------- 小工具 ----------
function h(tag, props, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === false) continue
    if (k === 'class') el.className = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v)
    else if (k === 'value') el.value = v
    else if (k === 'checked' || k === 'disabled') el[k] = Boolean(v)
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat()) if (c !== undefined && c !== null && c !== false) el.append(c)
  return el
}

const ago = (iso) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000))
  return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.floor(m / 60)} 小时前` : `${Math.floor(m / 1440)} 天前`
}
const resetText = (iso) => (iso ? `重置 ${new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}` : '')
const uuid = () => crypto.randomUUID()

function parseRoute() {
  const m = /^#\/p\/(.+)$/.exec(location.hash)
  return m ? { name: 'project', slug: decodeURIComponent(m[1]) } : { name: 'home' }
}

function bar(pct, cls) {
  const fill = h('div', { class: `bar-fill ${cls ?? ''}` })
  fill.style.width = `${pct}%` // 用 CSSOM 设置宽度（严格 CSP 下不能写 style 属性）
  return h('div', { class: 'bar' }, fill)
}

// ---------- 页面 ----------
function statusBar() {
  const chips = []
  if (st.meta) {
    chips.push(isOnline(st.meta) ? h('span', { class: 'chip ok', 'data-testid': 'online' }, '电脑在线') : h('span', { class: 'chip bad', 'data-testid': 'online' }, offlineText(st.meta)))
  }
  if (st.snap) chips.push(h('span', { class: 'dim' }, `快照 ${ago(st.snap.generatedAt)}`))
  return h('div', { class: 'status' }, chips)
}

function quotaView() {
  const bars = quotaBars(st.snap?.quota)
  if (!bars) return null
  return h(
    'section',
    { class: 'card', 'data-testid': 'quota' },
    bars.map((b) => h('div', { class: 'quota-row' }, h('div', { class: 'row' }, h('span', null, b.label), h('span', { class: 'dim' }, `${b.pct}% ${resetText(b.resetsAt)}`)), bar(b.pct, b.pct >= 90 ? 'bad' : b.pct >= 70 ? 'warn' : '')))
  )
}

function homeView() {
  const projects = st.snap.projects
  return h(
    'main',
    null,
    h('header', null, h('h1', null, 'Flagship'), statusBar()),
    quotaView(),
    projects.length === 0 ? h('p', { class: 'dim pad' }, '电脑上还没有打开的项目') : null,
    projects.map((p) => {
      const s = projectSummary(p)
      return h(
        'a',
        { class: 'card project-card', href: `#/p/${encodeURIComponent(p.slug)}`, 'data-testid': `project-${p.slug}` },
        h('div', { class: 'row' }, h('strong', null, p.name), p.state !== 'running' ? h('span', { class: 'chip' }, p.state === 'hibernated' ? '休眠' : '已关闭') : null),
        h('div', { class: 'counts' }, h('span', { class: s.pending > 0 ? 'count alert' : 'count' }, `待确认 ${s.pending}`), h('span', { class: s.problems > 0 ? 'count alert' : 'count' }, `异常 ${s.problems}`), h('span', { class: 'count' }, `执行中 ${s.active}`)),
        s.roadmap ? h('div', { class: 'roadmap' }, h('div', { class: 'row dim small' }, h('span', null, s.roadmap.title), h('span', null, `${s.roadmap.finished}/${s.roadmap.total}`)), bar(s.roadmap.pct)) : null
      )
    })
  )
}

function draft(key, init) {
  if (!st.drafts.has(key)) st.drafts.set(key, init())
  return st.drafts.get(key)
}

function needsUserCard(project, d) {
  const questions = d.questions
  const body = h('div', { class: 'body' }, d.body)
  if (!questions || questions.length === 0) {
    const key = `text:${project.slug}:${d.id}`
    const text = draft(key, () => ({ v: '' }))
    return h(
      'article',
      { class: 'card question', 'data-testid': `question-${d.id}` },
      h('div', { class: 'row' }, h('strong', null, `${d.id} ${d.title}`), h('span', { class: 'dim small' }, ago(d.since))),
      body,
      h('textarea', { id: key, rows: 2, placeholder: '文字回答…', value: text.v, onInput: (e) => (text.v = e.target.value) }),
      h('button', { class: 'btn primary', disabled: text.v.trim() === '', 'data-testid': 'answer-send', onClick: () => void send(project.slug, answerTextCommand(project.slug, d.id, text.v, uuid(), new Date().toISOString()), `回答 ${d.id}`, () => (text.v = '')) }, '发送回答')
    )
  }
  const key = `form:${project.slug}:${d.id}`
  const answers = draft(key, () => initialAnswers(questions))
  return h(
    'article',
    { class: 'card question', 'data-testid': `question-${d.id}` },
    h('div', { class: 'row' }, h('strong', null, `${d.id} ${d.title}`), h('span', { class: 'dim small' }, ago(d.since))),
    body,
    questions.map((q, qi) => {
      const a = answers[q.id]
      return h(
        'fieldset',
        { class: 'q' },
        h('legend', null, `${qi + 1}. ${q.prompt}`, q.type === 'multi' ? h('span', { class: 'dim small' }, '（可多选）') : null, q.optional ? h('span', { class: 'dim small' }, '（选填）') : null),
        (q.options ?? []).map((o, i) =>
          h(
            'label',
            { class: `opt${a.picked.includes(i) ? ' on' : ''}` },
            h('input', { type: q.type === 'multi' ? 'checkbox' : 'radio', name: `${key}:${q.id}`, checked: a.picked.includes(i), onChange: () => { answers[q.id] = togglePick(q, answers[q.id], i); render() } }),
            h('span', null, o, q.recommended?.includes(i) ? h('span', { class: 'dim small' }, '（建议）') : null)
          )
        ),
        q.type === 'text' || q.allowOther !== false
          ? h('input', { id: `${key}:${q.id}:t`, type: 'text', class: 'other', placeholder: q.type === 'text' ? '文字回答…' : '其他…', value: a.text, onInput: (e) => { answers[q.id] = { ...answers[q.id], text: e.target.value }; syncSubmit(key) } })
          : null
      )
    }),
    h('button', { class: 'btn primary', 'data-submit': key, disabled: !isFormComplete(questions, answers), 'data-testid': 'answer-send', onClick: () => void send(project.slug, answerCommand(project.slug, d.id, answers, uuid(), new Date().toISOString(), d.formKey), `回答 ${d.id}`) }, '提交回答')
  )
}

// 文字输入时只更新提交按钮的可用状态（避免整页重绘丢失输入焦点）
function syncSubmit(key) {
  const btn = document.querySelector(`[data-submit="${CSS.escape(key)}"]`)
  const [, slug, id] = key.split(':')
  const p = st.snap?.projects.find((x) => x.slug === slug)
  const d = p?.needsUser.find((x) => x.id === id)
  if (btn && d?.questions) btn.disabled = !isFormComplete(d.questions, st.drafts.get(key))
}

function sessionRow(project, s) {
  const actions = sessionActions(s)
  return h(
    'div',
    { class: 'session', 'data-testid': `session-${s.name}` },
    h(
      'div',
      { class: 'row' },
      h('span', null, h('strong', null, s.name), s.tier ? h('span', { class: 'chip' }, s.tier) : null, s.disabled ? h('span', { class: 'chip' }, '已禁用') : null),
      h('span', { class: `chip ${s.problem ? 'bad' : ''}` }, s.status)
    ),
    s.task ? h('div', { class: 'dim small' }, `任务 ${s.task}`) : null,
    s.problem ? h('div', { class: 'problem small' }, s.problem) : null,
    h(
      'div',
      { class: 'actions' },
      actions.map((a) => {
        const k = `${s.name}:${a}`
        return st.confirming === k
          ? h('span', { class: 'confirm' }, h('span', null, `确认${ACTION_LABEL[a]}？`), h('button', { class: 'btn danger', 'data-testid': 'confirm-yes', onClick: () => { st.confirming = null; void send(project.slug, sessionCommand(project.slug, s.name, a, uuid(), new Date().toISOString()), `${ACTION_LABEL[a]} ${s.name}`) } }, '确认'), h('button', { class: 'btn', onClick: () => { st.confirming = null; render() } }, '取消'))
          : h('button', { class: 'btn', 'data-testid': `action-${a}`, onClick: () => { st.confirming = k; render() } }, ACTION_LABEL[a])
      })
    )
  )
}

function sentView(slug) {
  const mine = st.sent.filter((c) => c.project === slug)
  if (mine.length === 0 && !st.sendError) return null
  return h(
    'section',
    { class: 'sent', 'data-testid': 'sent' },
    st.sendError ? h('div', { class: 'problem' }, st.sendError) : null,
    mine.map((c) => {
      const state = commandState(st.snap?.acks ?? [], c.id)
      return h('div', { class: `sent-row ${state.kind}` }, h('span', null, c.label), h('span', null, state.text))
    })
  )
}

function projectView() {
  const p = st.snap.projects.find((x) => x.slug === st.route.slug)
  if (!p) return h('main', null, h('header', null, h('a', { class: 'back', href: '#/' }, '‹ 返回'), h('h1', null, st.route.slug)), h('p', { class: 'dim pad' }, '电脑上没有这个项目（可能已关闭）'))
  const msg = draft(`msg:${p.slug}`, () => ({ v: '' }))
  return h(
    'main',
    { class: 'with-composer' },
    h('header', null, h('a', { class: 'back', href: '#/' }, '‹ 返回'), h('h1', null, p.name), statusBar()),
    sentView(p.slug),
    h('h2', null, `待确认（${p.needsUser.length}${p.pendingCount > p.needsUser.length ? ` / 共 ${p.pendingCount}` : ''}）`),
    p.needsUser.length === 0 ? h('p', { class: 'dim pad small' }, '没有等你回答的问题') : p.needsUser.map((d) => needsUserCard(p, d)),
    h('h2', null, `会话（${p.sessions.length}）`),
    h('section', { class: 'card' }, p.sessions.map((s) => sessionRow(p, s))),
    h('h2', null, `执行中任务（${p.active.length}）`),
    p.active.length === 0 ? h('p', { class: 'dim pad small' }, '没有执行中的任务') : h('section', { class: 'card' }, p.active.map((t) => h('div', { class: 'row task' }, h('span', null, `${t.id} ${t.title}`), h('span', { class: 'dim small' }, [t.level ? `L${t.level}` : '', t.assignee ?? ''].filter(Boolean).join(' · '))))),
    p.monitorAlerts.length > 0 ? h('h2', null, `monitor 告警（${p.monitorAlerts.length}）`) : null,
    p.monitorAlerts.map((a) => h('div', { class: 'card alert-card' }, h('div', { class: 'dim small' }, `${a.monitor} · ${ago(a.ts)}`), h('div', null, a.text))),
    h(
      'form',
      { class: 'composer', onSubmit: (e) => { e.preventDefault(); const text = msg.v.trim(); if (text) void send(p.slug, messageCommand(p.slug, text, uuid(), new Date().toISOString()), `消息：${text.slice(0, 20)}`, () => (msg.v = '')) } },
      h('textarea', { id: `msg:${p.slug}`, rows: 1, placeholder: `发消息到 ${p.name} 主入口…`, value: msg.v, onInput: (e) => { msg.v = e.target.value; e.target.nextSibling.disabled = msg.v.trim() === '' } }),
      h('button', { class: 'btn primary', type: 'submit', disabled: msg.v.trim() === '', 'data-testid': 'message-send' }, '发送')
    )
  )
}

function emptyView(text, extra) {
  return h('main', { class: 'center' }, h('h1', null, 'Flagship'), h('p', { 'data-testid': 'notice' }, text), extra ?? null)
}

function render() {
  const active = document.activeElement
  const focus = active?.id ? { id: active.id, s: active.selectionStart, e: active.selectionEnd } : null
  const scroll = window.scrollY
  let view
  if (!st.pairing) view = emptyView('请在电脑上扫码配对', h('p', { class: 'dim small' }, '在电脑 Flagship 的「设置 → 手机远程」里点「配对新手机」，用手机相机扫描二维码。'))
  else if (st.error && !st.snap) view = emptyView(st.error, st.error.includes('配对已失效') || st.error.includes('无法解密') ? h('button', { class: 'btn danger', onClick: () => void unpair() }, '清除配对') : h('button', { class: 'btn', onClick: () => void refresh() }, '重试'))
  else if (!st.loaded) view = emptyView('加载中…')
  else if (!st.snap) view = emptyView('等待电脑上传第一份快照…（电脑需要在线）')
  else view = st.route.name === 'project' ? projectView() : homeView()
  root.replaceChildren(view)
  if (st.snap && st.error) root.prepend(h('div', { class: 'banner bad', 'data-testid': 'error' }, st.error))
  if (focus) {
    const el = document.getElementById(focus.id)
    if (el) {
      el.focus()
      if (focus.s !== null && el.setSelectionRange) el.setSelectionRange(focus.s, focus.e)
    }
  }
  window.scrollTo(0, scroll)
}

// ---------- 数据与指令 ----------
let refreshing = false
async function refresh() {
  if (!st.pairing || !st.key || refreshing) return
  refreshing = true
  try {
    const r = await fetchSnapshot(st.pairing, st.key)
    st.error = ''
    if (r && r.seq >= st.seq) {
      st.seq = r.seq
      st.snap = r.snapshot
      st.meta = r.meta
    } else if (r) st.meta = r.meta
    st.loaded = true
    st.sent = st.sent.filter((c) => !st.snap?.acks.some((a) => a.cmdId === c.id && Date.now() - Date.parse(a.at) > 120_000)) // 结果出现一会儿后清掉
  } catch (e) {
    st.error = e instanceof ApiError ? e.message : '刷新失败'
    st.loaded = true
  } finally {
    refreshing = false
  }
  render()
  schedule()
}

async function send(project, command, label, after) {
  st.sendError = ''
  try {
    await sendCommand(st.pairing, st.key, command)
    st.sent.push({ id: command.id, label, project })
    if (after) after()
  } catch (e) {
    st.sendError = e instanceof ApiError ? `发送失败：${e.message}` : '发送失败'
  }
  render()
  schedule()
}

async function unpair() {
  await clearPairing()
  st.pairing = null
  st.key = null
  st.snap = null
  st.error = ''
  render()
}

let timer
function schedule() {
  clearTimeout(timer)
  if (document.visibilityState !== 'visible' || !st.pairing) return // 页面隐藏时停止拉取
  const waiting = st.snap ? st.sent.some((c) => commandState(st.snap.acks, c.id).kind === 'waiting') : false
  timer = setTimeout(() => void refresh(), waiting ? FAST_POLL_MS : POLL_MS)
}

// ---------- 启动 ----------
/** 配对：读取 URL 片段，存 IndexedDB，立即清掉片段（密钥不留在地址栏 / 历史里）。返回新的配对信息，没有片段返回 null。 */
async function adoptPairing() {
  const fromUrl = parsePairing(location.hash)
  if (!fromUrl) return null
  try {
    await savePairing(fromUrl)
  } catch {
    /* 存储失败：本次会话仍可用，只是下次要重新扫码 */
  }
  history.replaceState(null, '', location.pathname + location.search)
  st.route = parseRoute()
  return fromUrl
}

async function useKey(pairing) {
  st.pairing = pairing
  st.snap = null
  st.seq = -1
  st.meta = null
  st.error = ''
  st.loaded = false
  try {
    st.key = await importKey(pairing.k)
  } catch {
    st.key = null
    st.error = '无法解密（密钥格式不对，请重新扫码配对）'
    st.loaded = true
  }
}

async function boot() {
  const fromUrl = await adoptPairing()
  let pairing = fromUrl
  if (!pairing) {
    try {
      pairing = (await getPairing()) ?? null
    } catch {
      pairing = null
    }
  }
  if (pairing) await useKey(pairing)
  render()
  if (st.pairing && st.key) await refresh()
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => undefined)
}

window.addEventListener('hashchange', async () => {
  const fresh = await adoptPairing() // 在已打开的页面里再次扫码 / 粘贴配对链接
  if (fresh) {
    await useKey(fresh)
    render()
    void refresh()
    return
  }
  st.route = parseRoute()
  st.confirming = null
  render()
  window.scrollTo(0, 0)
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void refresh()
  else clearTimeout(timer)
})

void boot()
