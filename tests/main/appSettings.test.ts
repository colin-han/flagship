import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadSettings } from '../../src/main/appController'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flagship-settings-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const write = (v: unknown): Promise<void> => writeFile(join(dir, 'settings.json'), JSON.stringify(v))

describe('loadSettings sessionEnv', () => {
  it('accepts non-secret string entries', async () => {
    await write({ sessionEnv: { LANG: 'zh_CN.UTF-8', PATH: '/opt/bin:/usr/bin' } })
    expect(loadSettings(dir).sessionEnv).toEqual({ LANG: 'zh_CN.UTF-8', PATH: '/opt/bin:/usr/bin' })
  })
  it('absent → undefined', async () => {
    await write({})
    expect(loadSettings(dir).sessionEnv).toBeUndefined()
  })
  it('rejects secret-looking / profile keys, bad names and non-string values', async () => {
    for (const bad of [
      { ANTHROPIC_BASE_URL: 'x' },
      { CLAUDE_CODE_USE_BEDROCK: '1' },
      { GITHUB_TOKEN: 'x' },
      { MY_API_KEY: 'x' },
      { 'BAD-NAME': 'x' },
      { FOO: 1 }
    ]) {
      await write({ sessionEnv: bad })
      expect(() => loadSettings(dir)).toThrow(/sessionEnv/)
    }
    await write({ sessionEnv: ['x'] })
    expect(() => loadSettings(dir)).toThrow(/sessionEnv/)
  })
})
