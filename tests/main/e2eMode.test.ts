import { describe, expect, it } from 'vitest'
import { installE2eDialogStubs, isE2eMode } from '../../src/main/e2eMode'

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
