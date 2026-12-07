import { describe, expect, it, vi } from 'vitest'
import { isE2eMode, showMessageBox, showOpenDialog } from '../../src/main/e2eMode'

const fakeDialog = () => ({
  showMessageBox: vi.fn(() => Promise.resolve({ response: 1, checkboxChecked: false })),
  showOpenDialog: vi.fn(() => Promise.resolve({ canceled: false, filePaths: ['/repo'] }))
})

describe('e2e 模式下的原生对话框（TK-445）', () => {
  it('isE2eMode 只认 FLAGSHIP_E2E=1', () => {
    expect(isE2eMode({ FLAGSHIP_E2E: '1' })).toBe(true)
    expect(isE2eMode({})).toBe(false)
    expect(isE2eMode({ FLAGSHIP_E2E: '0' })).toBe(false)
  })

  it('e2e 模式：确认框不弹出，直接选第一个按钮并记日志，不会卡住等待', async () => {
    const d = fakeDialog()
    const logs: string[] = []
    const r = await showMessageBox(d, undefined, { message: '停止项目 Demo 前，还有 agent 正在工作', buttons: ['停止', '取消'] }, { FLAGSHIP_E2E: '1' }, (m) => logs.push(m))
    expect(r.response).toBe(0)
    expect(d.showMessageBox).not.toHaveBeenCalled()
    expect(logs.join()).toContain('停止项目 Demo 前，还有 agent 正在工作')
  })

  it('非 e2e 模式：原样调用 dialog.showMessageBox（无窗口时不带窗口参数）', async () => {
    const d = fakeDialog()
    const opts = { message: 'm' }
    expect((await showMessageBox(d, undefined, opts, {})).response).toBe(1)
    expect(d.showMessageBox).toHaveBeenCalledWith(opts)
  })

  it('选择文件 / 目录框：e2e 模式视为取消，其余原样调用', async () => {
    const d = fakeDialog()
    expect(await showOpenDialog(d, null, { properties: ['openDirectory'] }, { FLAGSHIP_E2E: '1' })).toEqual({ canceled: true, filePaths: [] })
    expect(d.showOpenDialog).not.toHaveBeenCalled()
    expect((await showOpenDialog(d, null, { properties: ['openDirectory'] }, {})).filePaths).toEqual(['/repo'])
  })
})
