import { describe, expect, it } from 'vitest'
import { retryableError } from '../../../src/main/review/mergeReviewVerdict'

describe('retryableError', () => {
  it.each([
    "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed … check your VPN or network and retry",
    'the network this request came from isn\'t allowed',
    'Request blocked before it reached Anthropic\'s API (HTTP 403)'
  ])('网络原因被拦截的 403 可重试：%s', (message) => {
    expect(retryableError(message)).toBe(true)
  })

  it.each([
    'API Error: 401 invalid api key',
    'API Error: 403 forbidden: your organization does not have access',
    'Error 403: unauthorized',
    'API Error: 404 model not found',
    'Please run /login'
  ])('鉴权、模型、配置类错误不可重试：%s', (message) => {
    expect(retryableError(message)).toBe(false)
  })

  it.each(['Claude AI usage limit reached', 'API Error: 503 overloaded', 'request timed out'])('限额、过载、超时可重试：%s', (message) => {
    expect(retryableError(message)).toBe(true)
  })
})
