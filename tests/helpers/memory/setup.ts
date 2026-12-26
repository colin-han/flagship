import { afterEach } from 'vitest'
import { installFakeChildProcess, takeBlockedCommands } from '../fakeGit/childProcess'
import { installMemoryTmp, takeDiskWrites } from './tmpFs'

// 普通测试组的 setupFiles：在被测代码加载之前装好
installMemoryTmp()
installFakeChildProcess()

// 被测代码往往会吞掉这类失败，所以在这里让用例失败，不能悄悄通过
afterEach(() => {
  const commands = takeBlockedCommands()
  const writes = takeDiskWrites()
  const list = [...commands.map((c) => `启动进程：${c}`), ...writes.map((w) => `写真实磁盘：${w}`)]
  if (list.length > 0) throw new Error(`普通测试不能启动真实进程、不能写真实磁盘。请把文件放在 tmpdir() 下（已接到内存）、给被测代码注入假实现，或把用例放进 vitest.config.ts 的 REAL_PROCESS_FILES：\n${list.slice(0, 10).join('\n')}`)
})
