import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { testGitEnv } from '../helpers/gitEnv'

/** 测试进程的 git 环境（TK-572）。 */
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'fl-gitenv-'))
  writeFileSync(join(dir, 'git'), '#!/bin/sh\n')
  chmodSync(join(dir, 'git'), 0o755)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('testGitEnv', () => {
  it('关掉落盘与后台清理；接在已有的 GIT_CONFIG_* 之后', () => {
    expect(testGitEnv({}, 'linux')).toEqual({
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'core.fsync', GIT_CONFIG_VALUE_0: 'none',
      GIT_CONFIG_KEY_1: 'gc.auto', GIT_CONFIG_VALUE_1: '0',
      GIT_CONFIG_KEY_2: 'maintenance.auto', GIT_CONFIG_VALUE_2: 'false'
    })
    const more = testGitEnv({ GIT_CONFIG_COUNT: '2' }, 'linux')
    expect(more).toMatchObject({ GIT_CONFIG_COUNT: '5', GIT_CONFIG_KEY_2: 'core.fsync' })
    expect(more).not.toHaveProperty('GIT_CONFIG_KEY_0')
  })

  it('不是 macOS、用户装了别的 git、找不到真正的 git：PATH 不变', () => {
    const never = (): string => {
      throw new Error('不该查找')
    }
    expect(testGitEnv({ PATH: '/usr/bin' }, 'linux', never)).not.toHaveProperty('PATH')
    expect(testGitEnv({ PATH: `${dir}:/usr/bin` }, 'darwin', never)).not.toHaveProperty('PATH')
    expect(testGitEnv({ PATH: '/usr/bin' }, 'darwin', () => '/no/such/git')).not.toHaveProperty('PATH')
  })

  it.runIf(process.platform === 'darwin')('会用到 /usr/bin/git 时：真正的 git 所在目录放到最前面', () => {
    expect(testGitEnv({ PATH: '/usr/bin:/bin' }, 'darwin', () => join(dir, 'git')).PATH).toBe(`${dir}:/usr/bin:/bin`)
  })
})
