import { describe, expect, it } from 'vitest'
import { GLM_CONTEXT_WINDOWS, GLM_ENDPOINTS, GLM_SECRET_KEY, glmProfileTemplate } from '../../src/shared/glmProfile'
import { SECRET_LIKE_RE, validateCustomProfile } from '../../src/main/session/modelProvider'

describe('智谱 GLM 预置模板（TK-189）', () => {
  it('默认国内端点；国际端点只换 BASE_URL', () => {
    const cn = glmProfileTemplate()
    const intl = glmProfileTemplate('intl')
    expect(cn.set.ANTHROPIC_BASE_URL).toBe('https://open.bigmodel.cn/api/anthropic')
    expect(intl.set.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic')
    expect({ ...cn.set, ANTHROPIC_BASE_URL: '' }).toEqual({ ...intl.set, ANTHROPIC_BASE_URL: '' })
    expect(Object.keys(GLM_ENDPOINTS)).toEqual(['cn', 'intl'])
  })

  it('模型映射与非敏感 env 与 glm.toml 一致', () => {
    const { set } = glmProfileTemplate()
    expect(set).toMatchObject({
      API_TIMEOUT_MS: '3000000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.7',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3-flash',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'glm-5.3'
    })
  })

  it('密钥只登记键名：set 里没有任何密钥类变量，且整体能通过 profile 校验', () => {
    const p = glmProfileTemplate()
    expect(p.secretKeys).toEqual([GLM_SECRET_KEY])
    expect(Object.keys(p.set).filter((k) => SECRET_LIKE_RE.test(k))).toEqual([])
    expect(() => validateCustomProfile('glm', p)).not.toThrow()
    expect(() => validateCustomProfile('glm-intl', glmProfileTemplate('intl'))).not.toThrow()
  })

  it('预填 glm 型号的 context 上限', () => {
    expect(GLM_CONTEXT_WINDOWS['glm-4.7']).toBe(200_000)
    expect(GLM_CONTEXT_WINDOWS['glm-5.3']).toBeGreaterThanOrEqual(100_000)
  })
})
