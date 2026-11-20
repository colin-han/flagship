import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SecretStore } from '../../../src/main/session/secretStore'
import { fakeCipher } from '../../helpers/fakeCipher'

const TOKEN = 'sk-plain-SECRET-0123456789'
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'secrets-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('SecretStore（D-31）', () => {
  it('写入后可读回；磁盘文件权限 0600 且不含明文；重新打开仍可读', () => {
    const s = new SecretStore(dir, fakeCipher())
    s.set({ ANTHROPIC_AUTH_TOKEN: TOKEN })
    expect(s.getAll()).toEqual({ ANTHROPIC_AUTH_TOKEN: TOKEN })
    expect(s.keys()).toEqual(['ANTHROPIC_AUTH_TOKEN'])
    const file = join(dir, 'secrets.json')
    expect(readFileSync(file, 'utf8')).not.toContain(TOKEN)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(new SecretStore(dir, fakeCipher()).getAll()).toEqual({ ANTHROPIC_AUTH_TOKEN: TOKEN })
  })

  it('拒绝非法变量名与空值', () => {
    const s = new SecretStore(dir, fakeCipher())
    expect(() => s.set({ 'a b': '1' })).toThrow('不合法')
    expect(() => s.set({ A: '' })).toThrow('不能为空')
  })

  it('加密不可用时：写入明确报错、读取为空，绝不落明文，也不动旧 .env.local', () => {
    writeFileSync(join(dir, '.env.local'), `ANTHROPIC_AUTH_TOKEN=${TOKEN}\n`)
    for (const cipher of [fakeCipher(false), undefined]) {
      const s = new SecretStore(dir, cipher)
      expect(s.available()).toBe(false)
      expect(() => s.set({ A: '1' })).toThrow('不可用')
      expect(s.getAll()).toEqual({})
    }
    expect(existsSync(join(dir, 'secrets.json'))).toBe(false)
    expect(existsSync(join(dir, '.env.local'))).toBe(true)
  })

  it('迁移：旧 .env.local 导入密钥库并改名 .env.local.migrated；库里已有同名键以库为准', () => {
    const s = new SecretStore(dir, fakeCipher())
    s.set({ ANTHROPIC_AUTH_TOKEN: 'newer' })
    writeFileSync(join(dir, '.env.local'), `ANTHROPIC_AUTH_TOKEN=old\n# c\nOTHER="two words"\n`)
    const logs: string[] = []
    const s2 = new SecretStore(dir, fakeCipher(), (m) => logs.push(m))
    expect(s2.getAll()).toEqual({ ANTHROPIC_AUTH_TOKEN: 'newer', OTHER: 'two words' })
    expect(existsSync(join(dir, '.env.local'))).toBe(false)
    expect(readFileSync(join(dir, '.env.local.migrated'), 'utf8')).toContain('OTHER')
    expect(logs.join('')).not.toContain('newer')
    expect(readFileSync(join(dir, 'secrets.json'), 'utf8')).not.toContain('two words')
  })
})
