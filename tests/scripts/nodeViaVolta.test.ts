import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// 本机看板 TK-71：agent 会话（经 volta 拉起）的环境里带着 volta 的递归保护变量
// _VOLTA_TOOL_RECURSION，此时裸 `node` 解析不到项目 pin、本机又没有默认 runtime，
// 会报「Node is not available」。scripts/ 下的 shell 脚本执行 node 必须走
// NODE_CMD / NODE（有 volta 时 `volta run node`，否则 `node`），与 YARN_CMD 同一写法。
// 静态守护：脚本代码行里不允许出现裸 node 调用，且必须定义了带 volta 分支的 NODE 变量。
const SCRIPTS = ['scripts/release.sh', 'scripts/install-local.sh']

describe('shell 脚本的 node 调用统一走 volta run（TK-71）', () => {
  it.each(SCRIPTS)('%s：代码行里没有裸 node，NODE 变量带 volta 分支与回退', (rel) => {
    const text = readFileSync(resolve(__dirname, '..', '..', rel), 'utf8')
    const bare = text
      .split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => !/^\s*#/.test(line)) // 注释行放行（如 node-pty 说明）
      .filter(({ line }) => !line.includes('$NODE')) // 已走 NODE_CMD / NODE 的放行
      .filter(({ line }) => /(^|[^a-zA-Z_.-])node /.test(line)) // 与合并检查同款正则
      .map(({ line, n }) => `${n}: ${line.trim()}`)
    expect(bare).toEqual([])
    expect(text).toMatch(/NODE(_CMD)?="volta run node"/)
    expect(text).toMatch(/NODE(_CMD)?="node"/)
  })
})
