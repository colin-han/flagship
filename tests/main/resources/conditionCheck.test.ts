import { describe, expect, it } from 'vitest'
import { runConditionCheck } from '../../../src/main/resources/conditionCheck'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/** 条件资源的检查脚本真实执行（D-136）：退出码、超时、无法执行；结果里不能带脚本原文。 */
describe('runConditionCheck', () => {
  it('按退出码与超时得出结果，不带脚本原文', async () => {
    expect(await runConditionCheck('echo 正常')).toEqual({ ok: true, detail: '正常' })
    expect(await runConditionCheck('echo 连不上; exit 1')).toEqual({ ok: false, detail: '连不上' })
    const missing = await runConditionCheck('no-such-command-xyz')
    expect(missing).toMatchObject({ ok: false, failed: true })
    const silent = await runConditionCheck(': marker-in-script; exit 3')
    expect(silent).toEqual({ ok: false, detail: '退出码 3' })
    const slow = await runConditionCheck('sleep 30 # marker-in-script', { timeoutMs: 300 })
    expect(slow.ok).toBe(false)
    expect(JSON.stringify(slow)).not.toContain('marker-in-script')
  }, REAL_PROCESS_TIMEOUT_MS)
})
