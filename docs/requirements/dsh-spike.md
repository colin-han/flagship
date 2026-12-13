# 附录：DSH 预研插件（TK-504）

> 配套 [dsh-integration.md](dsh-integration.md) §9。本文的代码只用于验证接口，**不是 M1 的正式实现**；M1（TK-505）可以照抄其中的写法，但要按 §9 的结论重写。下文用 `<spike>` 代表一个临时目录（如 `$TMPDIR/dsh-spike-xxxx`），不要用真实的个人目录。

## 1. 隔离安装

DSH 发布在 npm，入口包 `@deepseek-ai/dsh`，要求 node ≥ 24.9。本次锁定 `0.3.0-rc.1`（2026-12-12 发布，与方案调研时的 master 同期）。

```bash
mkdir -p <spike>/install <spike>/home <spike>/dshhome <spike>/documents <spike>/project
cd <spike>/install
echo '{"name":"dsh-spike-install","private":true}' > package.json
HOME=<spike>/home npm_config_cache=<spike>/npm-cache npm install @deepseek-ai/dsh@0.3.0-rc.1
```

运行时的环境（`<spike>/env.sh`）：

```bash
export DSH_HOME=<spike>/dshhome        # profile、存储、会话日志都在这里
export HOME=<spike>/home
export XDG_CONFIG_HOME=<spike>/home/.config
export XDG_DATA_HOME=<spike>/home/.local/share
export XDG_CACHE_HOME=<spike>/home/.cache
export DSH=<spike>/install/node_modules/@deepseek-ai/dsh/lib/bin.js
export NODE24=<node 24.9+ 的可执行文件>
```

**注意**：只设 `DSH_HOME` / `HOME` 不够。默认 workspace 的目录取自**系统的 Documents 目录**（macOS 上走系统 API，不看 `HOME`），第一次打开会在那里建 `deepseek-harness/default-workspace`。必须在 patch 里把 `workspace-controller.documentsDirectory` 指到临时目录（见 §2）。

## 2. Patch 覆盖层

`<spike>/spike.patch.yml`，启动时用 `--patch` 叠在 web profile 上（不改 profile 自己的 `cordis.patch.yml`）：

```yaml
- id: agent-default-model          # 默认模型改成插件里的脚本化假模型，不需要 API key
  config:
    provider: spike-fake
    model: spike-1
- id: session-title-llm            # 关掉标题生成，减少噪音
  disabled: true
- insert:
    - id: flagship-dsh-spike
      # 必须指向入口文件：指向包目录会报 ERR_UNSUPPORTED_DIR_IMPORT
      name: '<spike>/install/plugin/flagship-dsh-spike/lib/index.js'
- id: workspace-controller         # 默认 workspace 放进临时目录（见 §1 注意）
  config:
    documentsDirectory: <spike>/documents
# 打开 timed 提问：tool-ask-user 嵌在 agent preset 的 config.plugins 里，patch 只能按顶层 id 定位，
# 且 config 是整块替换。做法：从 `dsh --profile web --dump-config` 的输出里复制 `- id: preset-standard`
# 整块，只给其中的 tool-ask-user 加上：
#        config:
#          mode: timed
#          timeout: 120
```

插件放在 `<spike>/install/plugin/` 下，是为了让它的裸导入（`zod`、`@deepseek-ai/dsh-*`）从 `<spike>/install/node_modules` 解析到与宿主同一份。

## 3. 启动与驱动

```bash
. <spike>/env.sh
cd <spike>/project
timeout 1800 $NODE24 $DSH --profile web --patch <spike>/spike.patch.yml --no-open --port 3977
# 终端打印 dsh web: http://127.0.0.1:3977/?token=…
```

- 浏览器打开打印的地址；本次用 Playwright（headless Chromium）点击和截图。
- 假模型按**最后一条真实用户消息**（跳过 `<system-reminder>` 开头的注入消息）决定行为：`ask <秒>` → 调 `ask_user_question`（带 timeout）；`tool` → 调 `flagship_spike_echo`；`slow` → 慢速流式回复约 5 秒（用来测 steer）；其他 → `echo: …`。
- 右侧栏「+」→ guide 页「Flagship 看板（spike）」打开插件的 tab；按钮经内置 Remote `commands/execute` 调 host 侧的 `/spike` 命令。

## 4. 插件代码

### package.json

```json
{
  "name": "flagship-dsh-spike",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "main": "lib/index.js",
  "exports": {
    ".": "./lib/index.js",
    "./client": "./lib/client.js",
    "./package.json": "./package.json"
  },
  "dsh": {
    "client": {
      "platform": "web",
      "inject": [
        "@deepseek-ai/dsh-client-ui-sidebar-right",
        "@deepseek-ai/dsh-api-remotes"
      ]
    }
  },
  "peerDependencies": { "@deepseek-ai/cordis": "~4.2.0" }
}
```

`dsh.client` 声明 + `./client` 导出，是 client-modules 把浏览器端代码当插件加载的条件；`inject` 里列出的包会先于本插件加载。

### lib/index.js（host 侧）

```js
// Flagship × DSH 预研插件（TK-504）：只用于验证接口，不是正式实现。
import { appendFileSync } from 'node:fs'
import { z } from 'zod'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

export const name = 'flagship-dsh-spike'

const LOG = process.env.FLAGSHIP_SPIKE_LOG ?? 'flagship-dsh-spike.log'
function log(tag, data) {
  const line = JSON.stringify({ t: new Date().toISOString(), tag, data }, (_k, v) => (typeof v === 'bigint' ? String(v) : v))
  try { appendFileSync(LOG, line + '\n') } catch { /* ignore */ }
  console.log('[flagship-spike]', tag, line.length > 600 ? line.slice(0, 600) + '…' : line)
}

// ---------- 1. 脚本化假模型：按最后一条用户文本决定输出，不需要 API key ----------
const textOf = (m) => (m?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('')
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')) }, { once: true })
})
let callSeq = 0
class FakeAdapter extends LlmAdapter {
  async listModels(provider) {
    return [{ provider, id: 'spike-1', name: 'Spike scripted model' }]
  }
  async * stream(options) {
    const msgs = options.messages ?? []
    const last = msgs[msgs.length - 1]
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user' && !textOf(m).trimStart().startsWith('<system-reminder>'))
    const userText = textOf(lastUser).trim()
    const toolNames = (options.tools ?? []).map((t) => t.name)
    log('llm/request', { purpose: options.purpose, model: options.model, lastRole: last?.role, userText: userText.slice(0, 200), tools: toolNames, systemHasPolicy: JSON.stringify(msgs[0] ?? options.system ?? '').includes('flagship:policy-marker') })
    const text = async function * (s, delayMs = 0) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      for (const piece of s.match(/.{1,8}/gsu) ?? ['']) {
        if (delayMs) await sleep(delayMs, options.signal)
        yield { type: 'text-delta', index: 0, text: piece }
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: s } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const call = async function * (name, args) {
      const id = `spike-call-${Date.now()}-${++callSeq}`
      const json = JSON.stringify(args)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
    if (options.purpose && options.purpose !== 'agent') { yield * text('Spike title'); return }
    const lastReal = [...msgs].reverse().find((m) => m.role === 'tool' || (m.role === 'user' && !textOf(m).trimStart().startsWith('<system-reminder>')))
    if (lastReal?.role === 'tool') { yield * text(`tool result received: ${textOf(last).slice(0, 300)}`); return }
    // 用户刚通过 steer 插入的内容：最后一条是 user 且前一条 assistant 正在进行时也走这里
    if (userText.startsWith('ask')) {
      const timeout = Number(userText.split(/\s+/)[1] ?? 5)
      yield * call('ask_user_question', { questions: [{ id: 'q1', header: 'Spike', question: '[flagship] 选哪个方案？', options: [{ label: 'A2' }, { label: 'B' }] }], timeout })
      return
    }
    if (userText.startsWith('tool')) { yield * call('flagship_spike_echo', { text: userText }); return }
    if (userText.startsWith('slow')) { yield * text(`slow reply start … ${'.'.repeat(80)} end`, 400); return }
    yield * text(`echo: ${userText.slice(0, 200)} | turnMessages=${msgs.length}`)
  }
}

// ---------- 存储域 ----------
const noteRecord = z.object({ text: z.string(), at: z.string(), sessionId: z.string().optional(), workspaceId: z.string().optional() })
const mirrorRecord = z.object({ teamId: z.string(), taskId: z.string(), status: z.string(), subject: z.string(), ownerName: z.string().optional(), revision: z.number(), at: z.string() })
const questionRecord = z.object({ sessionId: z.string(), callId: z.string().optional(), status: z.string(), questions: z.array(z.any()), at: z.string(), answer: z.any().optional() })
const spec = defineDomain({
  name: 'flagship_spike',
  version: 1,
  tables: {
    notes: domainTable(noteRecord),
    team_mirror: domainTable(mirrorRecord),
    questions: domainTable(questionRecord),
  },
})

export function apply(ctx) {
  log('apply', { pid: process.pid })
  const shared = { domain: undefined, pending: new Map() }

  // 1. 假模型
  ctx.plugin({
    name: 'flagship-spike-llm',
    inject: ['llm'],
    apply(c) {
      c.llm.registerAdapter(['spike-fake'], new FakeAdapter())
      log('llm/registered', {})
    },
  })

  // 2. session/event：监听所有会话的已提交事件，挑出 team/*
  const seenTypes = new Map()
  ctx.on('session/event', (session, event) => {
    const type = event?.type
    seenTypes.set(type, (seenTypes.get(type) ?? 0) + 1)
    if (typeof type === 'string' && (type.startsWith('team/') || type.startsWith('user/') || type === 'command/run' || type === 'turn/start' || type === 'turn/end')) {
      log('session/event', { session: session?.id ?? String(session), type, seq: event.seq, data: event.data })
    }
    if (type === 'team/task' && shared.domain) {
      const snap = event.data?.task ?? event.data
      const teamId = String(session?.id ?? '')
      if (snap?.id) {
        void shared.domain.table('team_mirror').put(`${teamId}:${snap.id}`, { teamId, taskId: String(snap.id), status: String(snap.status), subject: String(snap.subject ?? ''), ownerName: snap.ownerName, revision: Number(snap.revision ?? 0), at: new Date().toISOString() })
          .catch((e) => log('mirror/error', String(e)))
      }
    }
  })

  // 3. storageDomain + domain/changed
  ctx.plugin({
    name: 'flagship-spike-storage',
    inject: ['storageDomain'],
    async apply(c) {
      const domain = await c.storageDomain.open(spec)
      shared.domain = domain
      c.effect(() => () => { shared.domain = undefined; void domain.close() })
      c.on('domain/changed', (change) => { if (change.domain === 'flagship_spike') log('domain/changed', change) })
      log('storage/opened', { notes: domain.table('notes').size })
    },
  })

  // 4. workspaceRegistry
  const workspaceOf = (c, sessionId) => {
    try {
      const all = c.workspaceRegistry.list()
      const ws = all.find((w) => (w.sessionIds ?? w.record?.sessionIds ?? []).map(String).includes(String(sessionId)))
      return { count: all.length, found: ws ? { id: ws.id, path: ws.path ?? ws.record?.path, title: ws.title ?? ws.record?.title } : null, sample: all.slice(0, 1).map((w) => Object.keys(w)) }
    } catch (e) { return { error: String(e) } }
  }

  // 5. user-questions/request answerer
  ctx.plugin({
    name: 'flagship-spike-questions',
    inject: ['userQuestions', 'agents'],
    apply(c) {
      c.on('user-questions/request', async (request, next) => {
        const qs = request.questions ?? []
        const sessionId = String(request.agent?.id ?? request.agent?.sessionId ?? '')
        log('user-questions/request', { sessionId, wait: request.wait, questions: qs })
        if (!qs.some((q) => String(q.question).startsWith('[flagship]'))) return next()
        const key = request.wait?.callId ? String(request.wait.callId) : `nocall-${Date.now()}`
        await shared.domain?.table('questions').put(key, { sessionId, callId: request.wait?.callId, status: 'open', questions: qs, at: new Date().toISOString() })
        return await new Promise((resolve, reject) => {
          shared.pending.set(key, { resolve, agent: request.agent, sessionId })
          request.signal?.addEventListener('abort', () => {
            log('user-questions/aborted', { key, reason: String(request.signal.reason ?? '') })
            shared.pending.delete(key)
            void shared.domain?.table('questions').update(key, (r) => ({ ...r, status: 'continued' })).catch(() => {})
            reject(request.signal.reason ?? new Error('aborted'))
          }, { once: true })
        })
      }, { prepend: true })
      shared.answer = async (agentForLate, text) => {
        const table = shared.domain?.table('questions')
        const entries = table ? [...table.entries()] : []
        const target = entries.reverse().find(([, r]) => r.status === 'open' || r.status === 'continued')
        if (!target) return 'no open question'
        const [key, rec] = target
        const answer = { answers: [{ id: 'q1', selected: [text] }] }
        const live = shared.pending.get(key)
        if (live) {
          shared.pending.delete(key)
          live.resolve(answer)
          await table.update(key, (r) => ({ ...r, status: 'answered-in-window', answer }))
          return `answered in window: ${key}`
        }
        const agent = c.agents.get(rec.sessionId) ?? agentForLate
        const ok = c.userQuestions.answer(agent, rec.callId, answer)
        await table.update(key, (r) => ({ ...r, status: ok ? 'answered-late' : 'late-rejected', answer }))
        return `late answer via userQuestions.answer → ${ok}`
      }
    },
  })

  // 6. 模型工具 + system prompt 段
  ctx.plugin({
    name: 'flagship-spike-tools',
    inject: ['tools', 'systemPrompt'],
    apply(c) {
      c.tools.register(defineTool({
        name: 'flagship_spike_echo',
        description: 'Spike tool: echo text back (Flagship TK-504).',
        parameters: { text: { type: 'string', required: true, description: 'text to echo' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args, exec) {
          log('tool/execute', { args, session: String(exec?.agent?.id ?? '') })
          return `flagship_spike_echo: ${args.text}`
        },
      }))
      c.systemPrompt.section({
        name: 'flagship:policy',
        order: 900,
        text: 'flagship:policy-marker — 项目任务用 task_*，会话内分工用 team_task_*；需要用户决定的事先找相关讨论。',
        interpolate: false,
        retirement: 'flagship:policy no longer applies.',
      })
      log('tools/registered', {})
    },
  })

  // 7. host 侧命令：供右侧栏 tab 经内置 Remote（commands/execute）调用
  ctx.plugin({
    name: 'flagship-spike-commands',
    inject: ['commands', 'agents', 'agentTeams', 'workspaceRegistry', 'sessionController'],
    apply(c) {
      const resolveTarget = async (id, fallback) => {
        if (!id) return { agent: fallback, how: 'self' }
        const live = c.agents.get(id)
        if (live) return { agent: live, how: 'live' }
        const r = await c.sessionController.resolveAgent(id)
        log('resolveAgent', { id, keys: Object.keys(r ?? {}), ok: r?.ok })
        return { agent: r?.agent ?? r?.value ?? (r?.ok ? r : undefined), how: 'resumed', raw: r?.ok === false ? r : undefined }
      }
      const msg = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      c.commands.register({
        name: 'spike',
        description: 'Flagship DSH spike actions',
        input: { hint: 'state | note <t> | team [rootId] | send <followup|steer|inject> <sessionId|self> <text> | answer <label>' },
        async handler(inv) {
          const agent = inv.agent
          const [sub, ...rest] = inv.rawInput.trim().split(/\s+/)
          const sid = String(agent.id)
          try {
            if (sub === 'state' || !sub) {
              const d = shared.domain
              const state = {
                session: sid,
                status: agent.status,
                workspace: workspaceOf(c, sid),
                liveAgents: c.agents.list().map((a) => `${a.id}:${a.status}`),
                notes: d ? [...d.table('notes').entries()].slice(-5) : 'domain not open',
                mirror: d ? [...d.table('team_mirror').entries()].map(([, r]) => r).slice(-8) : [],
                questions: d ? [...d.table('questions').entries()].slice(-3).map(([k, r]) => ({ k, status: r.status, callId: r.callId })) : [],
                teamEnabled: (() => { try { return c.agentTeams.isEnabled(agent) } catch (e) { return String(e) } })(),
              }
              return { kind: 'success', text: JSON.stringify(state, null, 1) }
            }
            if (sub === 'note') {
              const ws = workspaceOf(c, sid)
              await shared.domain.table('notes').put(`n-${Date.now()}`, { text: rest.join(' '), at: new Date().toISOString(), sessionId: sid, workspaceId: ws.found?.id })
              return { kind: 'success', text: 'note saved' }
            }
            if (sub === 'team') {
              const { agent: lead, how } = await resolveTarget(rest[0], agent)
              if (!lead) return { kind: 'error', text: `no live lead (${how})` }
              if (!c.agentTeams.isEnabled(lead)) await c.agentTeams.setEnabled(lead, true)
              const t = await c.agentTeams.createTask(lead, { subject: `seed ${new Date().toISOString().slice(11, 19)}`, description: 'seeded by flagship spike' })
              log('team/created', { how, lead: String(lead.id), task: t })
              return { kind: 'success', text: `created ${t.id} rev ${t.revision} (${how})` }
            }
            if (sub === 'complete') {
              const tasks = c.agentTeams.listTasks(agent)
              const t = tasks.find((x) => x.status !== 'completed')
              if (!t) return { kind: 'error', text: 'no task' }
              const a = await c.agentTeams.updateTask(agent, { taskId: t.id, expectedRevision: t.revision, action: 'claim' })
              const b = await c.agentTeams.updateTask(agent, { taskId: t.id, expectedRevision: a.revision, action: 'complete' })
              return { kind: 'success', text: `completed ${b.id} rev ${b.revision}` }
            }
            if (sub === 'send') {
              const [mode, target, ...words] = rest
              const { agent: to, how } = await resolveTarget(target === 'self' ? undefined : target, agent)
              if (!to) return { kind: 'error', text: `target not resolved (${how})` }
              const before = to.status
              to[mode](msg(words.join(' ') || `${mode} from spike tab`))
              log('send', { mode, target: String(to.id), how, statusBefore: before, statusAfter: to.status })
              return { kind: 'success', text: `${mode} → ${to.id} (${how}, status before=${before})` }
            }
            if (sub === 'answer') return { kind: 'success', text: await shared.answer(agent, rest.join(' ') || 'A2') }
            return { kind: 'error', text: `unknown sub ${sub}` }
          } catch (e) {
            log('command/error', { sub, error: String(e?.stack ?? e) })
            return { kind: 'error', text: String(e?.message ?? e) }
          }
        },
      })
      log('commands/registered', {})
    },
  })

  ctx.on('ready', () => log('ready', {}))
  ctx.effect(() => () => log('dispose', { seenTypes: Object.fromEntries(seenTypes) }))
}
```

### lib/client.js（浏览器端）

DSH 的浏览器端包是 tsdown 打出来的 lazy-CJS 格式（`window.__ModuleLoader__.load({id, factory})`），外部插件没有 DSH 的构建预设，这里直接手写；`react` 等共享模块用 `require` 取宿主那一份。

```js
window.__ModuleLoader__.load({id:`flagship-dsh-spike`,factory:require=>{var module={exports:{}};var exports=module.exports;
const React=require("react");
const h=React.createElement;
const ID='flagship-dsh-spike';
function unwrap(r){ if(r&&typeof r==='object'&&'ok' in r){ return r.ok? r.value : {error:r.error} } return r }
function SpikeBody(props){
  const [out,setOut]=React.useState('（点「刷新状态」）');
  const [target,setTarget]=React.useState('self');
  const run=async(line)=>{
    setOut('… '+line);
    try{
      const r=unwrap(await props.run(line));
      const text=r&&r.result? (r.result.text ?? JSON.stringify(r.result)) : JSON.stringify(r,null,1);
      setOut(line+'\n→ '+text);
    }catch(e){ setOut(line+'\n✗ '+String(e&&e.message||e)) }
  };
  const btn=(label,line)=>h('button',{key:label,onClick:()=>run(typeof line==='function'?line():line),style:{margin:'2px',padding:'2px 6px'}},label);
  return h('div',{style:{padding:'8px',fontSize:'12px',overflow:'auto',height:'100%'}},
    h('div',{style:{fontWeight:'bold',marginBottom:'4px'}},'Flagship spike · session '+String(props.sessionId)),
    h('div',null,
      btn('刷新状态','/spike state'),
      btn('写一条 note','/spike note hello-from-tab'),
      btn('Lead 建 Team 任务','/spike team'),
      btn('认领并完成一个任务','/spike complete'),
      btn('回答提问 A2','/spike answer A2')),
    h('div',{style:{marginTop:'6px'}},'目标会话：',
      h('input',{value:target,onChange:e=>setTarget(e.target.value),style:{width:'60%'}})),
    h('div',null,
      btn('followup',()=>`/spike send followup ${target} hello followup from tab`),
      btn('steer',()=>`/spike send steer ${target} hello steer from tab`),
      btn('inject',()=>`/spike send inject ${target} hello inject from tab`),
      btn('冷会话建任务',()=>`/spike team ${target}`)),
    h('pre',{style:{whiteSpace:'pre-wrap',marginTop:'8px',background:'rgba(127,127,127,.12)',padding:'6px'}},out));
}
const inject=['slots','sidebarRightTabs','remote','remote.commands'];
function apply(ctx){
  ctx.effect(()=>ctx.sidebarRightTabs.register({
    id:ID, kind:'flagship-spike', priority:'extension', title:()=> 'Flagship',
    guide:[{id:'open',order:90,title:()=> 'Flagship 看板（spike）',description:()=> 'TK-504 预研 tab'}],
  }),'flagship-spike.type');
  const injectProps=(sessionId)=>({ sessionId, run:(line)=>ctx.remote.commands.execute(sessionId,line,[]) });
  ctx.effect(()=>ctx.slots.inject('sidebar.right.pane.tab',()=>ctx.slots.register({name:'sidebar.right.pane.tab',key:ID,inject:injectProps},SpikeBody)),'flagship-spike.body');
  console.log('[flagship-spike] client applied');
}
exports.apply=apply;exports.inject=inject;return module.exports}});
```
