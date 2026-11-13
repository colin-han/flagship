// postinstall：确保 node-pty 的 spawn-helper 可执行。
// 探针发现 prebuilds/<platform>-<arch>/spawn-helper 没有 +x；若 node-pty 加载落到 prebuilds，
// 打开终端会报 `posix_spawnp failed`。build/Release 下的副本由 electron-builder install-app-deps 生成。
import { chmodSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

const root = join(import.meta.dirname, '..', 'node_modules', 'node-pty')
const dirs = ['build/Release', `prebuilds/${process.platform}-${process.arch}`]
let found = false
for (const d of dirs) {
  const helper = join(root, d, 'spawn-helper')
  if (!existsSync(helper)) continue
  found = true
  const mode = statSync(helper).mode
  if ((mode & 0o111) !== 0o111) {
    chmodSync(helper, mode | 0o755)
    process.stdout.write(`[fix-node-pty] 已为 ${helper} 添加可执行权限\n`)
  }
}
if (process.platform !== 'win32' && !found) {
  process.stderr.write('[fix-node-pty] 未找到 node-pty 的 spawn-helper，请检查 node-pty 是否安装成功\n')
  process.exitCode = 1
}
if (!existsSync(join(root, 'build', 'Release', 'pty.node'))) {
  process.stderr.write('[fix-node-pty] 警告：未找到按 Electron ABI 构建的 build/Release/pty.node（electron-builder install-app-deps 是否成功？）\n')
}
