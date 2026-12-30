// 端到端测试用的 stub：模拟建项目助手的 `claude -p --input-format stream-json --output-format stream-json` 多轮会话（TK-478）。
// 从 stdin 逐行读用户消息，向 stdout 写与真实 CLI 同形态的事件（system init / stream_event / assistant / result），从不连网。
// - 开场指令（app 代发）：像真实助手一样经 MCP 调 setup_* 写预览，再回复一段 Markdown；
// - 消息里含「创建项目」：调 setup_create，把结果说给用户；
// - 以 `/tool <名字> <JSON 参数>` 开头的消息：照样调用该 setup_* 工具，把返回文字说给用户（e2e 用它模拟助手在对话里改设置 / 换仓库）；
// - 换仓库后 app 代发的交接消息（含「把仓库目录从」）：回复新进程的 cwd 与交接里的仓库路径，证明新进程在新目录；
// - 其他消息：回复「收到：…」。
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const argOf = (flag) => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}
const mcp = JSON.parse(readFileSync(argOf('--mcp-config') ?? '', 'utf8')).mcpServers.flagship
const sessionId = argOf('--resume') ?? 'stub-chat-session'
let msgSeq = 0
let rpcSeq = 0

const out = (ev) => process.stdout.write(`${JSON.stringify({ ...ev, session_id: sessionId })}\n`)
const stream = (event) => out({ type: 'stream_event', event })

async function callTool(name, toolArgs) {
  const res = await globalThis.fetch(mcp.url, {
    method: 'POST',
    headers: { ...mcp.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcSeq, method: 'tools/call', params: { name, arguments: toolArgs } })
  })
  const body = await res.json()
  return body.result?.content?.[0]?.text ?? body.error?.message ?? ''
}

/** 一条助手消息里的工具调用：先吐 tool_use 块（界面显示状态），再真正调用 */
async function tool(id, name, toolArgs) {
  stream({ type: 'content_block_start', content_block: { type: 'tool_use', id: `toolu_${id}`, name: `mcp__flagship__${name}`, input: {} } })
  out({ type: 'assistant', message: { id, content: [{ type: 'tool_use', id: `toolu_${id}`, name: `mcp__flagship__${name}`, input: toolArgs } ] } })
  return callTool(name, toolArgs)
}

/** 流式回复一段文字：分几块 text_delta，再给整条 assistant */
function say(text) {
  const id = `msg_stub_${++msgSeq}`
  stream({ type: 'message_start', message: { id } })
  stream({ type: 'content_block_start', content_block: { type: 'text', text: '' } })
  const step = Math.max(1, Math.ceil(text.length / 4))
  for (let i = 0; i < text.length; i += step) stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: text.slice(i, i + step) } })
  out({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } })
  stream({ type: 'message_stop' })
}

async function turn(text) {
  if (text.startsWith('（app 代发）') && text.includes('把仓库目录从')) {
    say(`已在新仓库重新读取：cwd=${process.cwd()}；交接：${text.split('\n')[0]}`)
  } else if (text.startsWith('/tool ')) {
    const [, name, ...rest] = text.split(' ')
    const id = `msg_stub_${++msgSeq}`
    stream({ type: 'message_start', message: { id } })
    const result = await tool(id, name, JSON.parse(rest.join(' ') || '{}'))
    stream({ type: 'message_stop' })
    say(`工具 ${name} 返回：\n\n${result.split('\n')[0]}`)
  } else if (text.startsWith('（app 代发）')) {
    const id = `msg_stub_${++msgSeq}`
    stream({ type: 'message_start', message: { id } })
    await tool(id, 'setup_settings', { name: 'Chat Demo', mainBranch: 'main', goal: '在聊天里建的演示项目' })
    await tool(id, 'setup_requirement', { text: '# 需求初稿\n\n一个用聊天建的演示项目。' })
    await tool(id, 'setup_discussion', { title: '技术选型', body: '用什么框架？' })
    await tool(id, 'setup_task', { title: '搭项目骨架', body: '## 背景\n新项目\n## 要做什么\n骨架\n## 验收条件\n能跑', priority: 'P0', level: 4 })
    stream({ type: 'message_stop' })
    say('我读了仓库，这是一个 **e2e 测试仓库**。已在右侧预览里拟好：\n\n- 名称：Chat Demo\n- 主工作分支：`main`\n- 1 个讨论、1 个任务\n\n没问题就说「创建项目」。')
  } else if (text.includes('创建项目')) {
    const id = `msg_stub_${++msgSeq}`
    stream({ type: 'message_start', message: { id } })
    const result = await tool(id, 'setup_create', {})
    stream({ type: 'message_stop' })
    say(`好的，按预览创建：名称 Chat Demo，主工作分支 main，1 个讨论、1 个任务。\n\n${result}`)
  } else {
    say(`收到：${text}`)
  }
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })
}

out({ type: 'system', subtype: 'init', cwd: process.cwd(), tools: ['Read', 'Glob', 'Grep', 'Bash'] })
let queue = Promise.resolve()
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  // 协调者的消息前面有 app 附的 memory 与时间，去掉后按用户原话处理
  const text = (typeof msg.message?.content === 'string' ? msg.message.content : '').replace(/^(?:[\s\S]*\n)?（现在是 [^）]*）\n/, '')
  queue = queue.then(() => turn(text)).catch((e) => process.stderr.write(`stub 出错：${e instanceof Error ? e.message : String(e)}\n`))
})
