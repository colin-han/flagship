// e2e 启动前的资源锁检查（TK-492，docs/requirements/resources.md §6.1）：纯函数部分，便于单测。
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const pad = (n) => String(n).padStart(2, '0')
const hm = (ms) => {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 本机所有 Flagship 数据目录下的锁文件（正式版与开发版各一个）。
 * env.FLAGSHIP_RESOURCE_LOCK_FILES（用系统路径分隔符 `:` 分隔）只给测试检查逻辑本身用。
 */
export function lockFilePaths(env = process.env, platform = process.platform, home = homedir()) {
  const override = env.FLAGSHIP_RESOURCE_LOCK_FILES?.trim()
  if (override) return override.split(':').filter(Boolean)
  const appData =
    platform === 'darwin' ? join(home, 'Library', 'Application Support') : platform === 'win32' ? env.APPDATA || join(home, 'AppData', 'Roaming') : env.XDG_CONFIG_HOME || join(home, '.config')
  return ['Flagship', 'Flagship-dev'].map((d) => join(appData, d, 'resource-locks.json'))
}

/**
 * 从锁文件内容判断能否跑 e2e：资源处于让出中 / 独占中（且可独占期还没结束）就拒绝。
 * 已过 windowEnd 的状态视为过期（app 关闭期间没推进），不拦。
 * @param {{ path: string, content: string }[]} files
 * @param {number} now
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkLocks(files, now) {
  for (const f of files) {
    let data
    try {
      data = JSON.parse(f.content)
    } catch {
      continue // 损坏的文件不拦：锁管理器自己会兜底
    }
    const states = Array.isArray(data?.states) ? data.states : []
    for (const s of states) {
      if (!s || (s.phase !== 'yielding' && s.phase !== 'exclusive')) continue
      const end = typeof s.windowEnd === 'string' ? Date.parse(s.windowEnd) : NaN
      if (Number.isFinite(end) && end <= now) continue
      const req = Array.isArray(data.requests) ? data.requests.find((r) => r?.id === s.request) : undefined
      const who = req ? `（${req.project} ${req.task}）` : ''
      const phase = s.phase === 'exclusive' ? '独占中' : '让出中（即将被独占）'
      const until = Number.isFinite(end) ? `，预计 ${hm(end)} 恢复共享` : ''
      return { ok: false, reason: `本机计算资源${phase}${who}${until}。e2e 会干扰独占任务（如性能测量），拒绝运行；请等资源回到共享状态后再跑（锁文件：${f.path}）` }
    }
  }
  return { ok: true }
}
