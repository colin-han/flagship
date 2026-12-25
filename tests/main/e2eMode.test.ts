import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { installE2eDialogStubs, isE2eMode, installE2ePipeGuard } from '../../src/main/e2eMode'

const target = (): { showMessageBox: unknown; showOpenDialog: unknown } => ({ showMessageBox: 'orig-box', showOpenDialog: 'orig-open' })

describe('e2e 模式下的原生对话框默认桩（TK-445）', () => {
  it('isE2eMode 只认 FLAGSHIP_E2E=1', () => {
    expect(isE2eMode({ FLAGSHIP_E2E: '1' })).toBe(true)
    expect(isE2eMode({})).toBe(false)
    expect(isE2eMode({ FLAGSHIP_E2E: '0' })).toBe(false)
  })

  it('非 e2e 模式：不替换任何方法', () => {
    const d = target()
    expect(installE2eDialogStubs(d, {})).toBe(false)
    expect(d).toEqual({ showMessageBox: 'orig-box', showOpenDialog: 'orig-open' })
  })

  it('e2e 模式：确认框不弹出，直接选第一个按钮并记日志；选择框视为取消', async () => {
    const d = target()
    const logs: string[] = []
    expect(installE2eDialogStubs(d, { FLAGSHIP_E2E: '1' }, (m) => logs.push(m))).toBe(true)
    const box = d.showMessageBox as (...a: unknown[]) => Promise<{ response: number; checkboxChecked: boolean }>
    expect(await box({ message: '停止项目 Demo 前，还有 agent 正在工作' })).toEqual({ response: 0, checkboxChecked: false })
    expect(await box({}, { message: '带窗口参数' })).toEqual({ response: 0, checkboxChecked: false })
    expect(logs.join()).toContain('停止项目 Demo 前，还有 agent 正在工作')
    expect(logs.join()).toContain('带窗口参数')
    expect(await (d.showOpenDialog as () => Promise<unknown>)()).toEqual({ canceled: true, filePaths: [] })
  })
})

describe('installE2ePipeGuard（本机看板 TK-575）', () => {
  const broken = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  const setup = (env: { FLAGSHIP_E2E?: string }) => {
    const out = new EventEmitter()
    const err = new EventEmitter()
    const exit = vi.fn()
    return { out, err, exit, installed: installE2ePipeGuard([out, err], exit, env) }
  }

  it('e2e 模式：输出管道断开就直接退出', () => {
    const g = setup({ FLAGSHIP_E2E: '1' })
    expect(g.installed).toBe(true)
    g.out.emit('error', broken)
    g.err.emit('error', broken)
    expect(g.exit).toHaveBeenCalledTimes(2)
  })

  it('e2e 模式：其他错误照旧抛出', () => {
    const g = setup({ FLAGSHIP_E2E: '1' })
    expect(() => g.out.emit('error', new Error('磁盘满'))).toThrow('磁盘满')
    expect(g.exit).not.toHaveBeenCalled()
  })

  it('正式版：不装任何处理', () => {
    const g = setup({})
    expect(g.installed).toBe(false)
    expect(g.out.listenerCount('error')).toBe(0)
  })
})
