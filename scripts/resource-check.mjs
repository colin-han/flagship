#!/usr/bin/env node
// e2e 启动前检查本机计算资源锁（TK-492）：资源处于独占或让出中时拒绝运行，并提示原因与预计恢复时间。
// 即使会话没收到 app 的通知，也拦得住。yarn e2e / e2e:headed / 单个 spec 都经过这里。
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import console from 'node:console'
import { checkLocks, lockFilePaths } from './resource-check-lib.mjs'

const files = []
for (const path of lockFilePaths()) {
  try {
    files.push({ path, content: await readFile(path, 'utf8') })
  } catch {
    // 没有锁文件 = 从未用过资源锁
  }
}
const r = checkLocks(files, Date.now())
if (!r.ok) {
  console.error(`[resource-check] ${r.reason}`)
  process.exit(1)
}
