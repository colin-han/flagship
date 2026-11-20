import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../helpers/timeouts'

/**
 * sign-mac.sh 回归（TK-226）：macOS 自带 /bin/bash 3.2 在 set -u 下展开空数组会报 unbound variable，
 * 导致证书存在也回退 ad-hoc。这里用 /bin/bash 真实运行脚本，PATH 注入假的 security / codesign。
 */
const SCRIPT = resolve(__dirname, '../../scripts/sign-mac.sh')
let dir: string
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }))

function run(identities: string, env: Record<string, string> = {}): { code: number | null; out: string; calls: string[] } {
  dir = mkdtempSync(join(tmpdir(), 'sign-mac-'))
  const bin = join(dir, 'bin')
  spawnSync('mkdir', ['-p', bin])
  const log = join(dir, 'calls.log')
  writeFileSync(join(bin, 'security'), `#!/bin/sh\necho "security $*" >> "${log}"\ncat <<'EOF'\n${identities}\nEOF\n`)
  writeFileSync(join(bin, 'codesign'), `#!/bin/sh\necho "codesign $*" >> "${log}"\n`)
  chmodSync(join(bin, 'security'), 0o755)
  chmodSync(join(bin, 'codesign'), 0o755)
  const r = spawnSync('/bin/bash', [SCRIPT, '/tmp/Fake.app', 'com.flagship.app'], {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, ...env }
  })
  let calls: string[] = []
  try {
    calls = readFileSync(log, 'utf8').trim().split('\n')
  } catch {
    /* 没有调用 */
  }
  return { code: r.status, out: r.stdout + r.stderr, calls }
}

describe('sign-mac.sh（/bin/bash）', () => {
  it(
    '未设置钥匙串变量且证书存在：用证书签名，无 unbound variable',
    () => {
      const r = run('  1) ABCDEF "Flagship Local Signing"\n     1 valid identities found')
      expect(r.out).not.toContain('unbound variable')
      expect(r.out).toContain('已用「Flagship Local Signing」签名')
      expect(r.calls.some((c) => c.startsWith('codesign') && c.includes('--sign Flagship Local Signing'))).toBe(true)
      expect(r.calls.some((c) => c.includes('--sign -'))).toBe(false)
      expect(r.code).toBe(0)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '指定钥匙串：security 与 codesign 都带上钥匙串参数',
    () => {
      const r = run('  1) ABCDEF "Flagship Local Signing"', { FLAGSHIP_SIGN_KEYCHAIN: '/tmp/x.keychain' })
      expect(r.out).not.toContain('unbound variable')
      expect(r.calls.find((c) => c.startsWith('security'))).toContain('/tmp/x.keychain')
      expect(r.calls.find((c) => c.startsWith('codesign'))).toContain('--keychain /tmp/x.keychain')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '证书不存在：警告并回退 ad-hoc，不失败',
    () => {
      const r = run('     0 valid identities found')
      expect(r.out).toContain('未找到代码签名证书')
      expect(r.calls.some((c) => c.includes('--sign -'))).toBe(true)
      expect(r.code).toBe(0)
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})
