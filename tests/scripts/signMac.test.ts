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

function run(identities: string, env: Record<string, string> = {}, validIdentities: string = identities): { code: number | null; out: string; calls: string[] } {
  dir = mkdtempSync(join(tmpdir(), 'sign-mac-'))
  const bin = join(dir, 'bin')
  spawnSync('mkdir', ['-p', bin])
  const log = join(dir, 'calls.log')
  // 带 -v 只返回有效身份，不带 -v 返回全部
  writeFileSync(join(bin, 'security'), `#!/bin/sh\necho "security $*" >> "${log}"\ncase " $* " in *" -v "*) cat <<'EOF'\n${validIdentities}\nEOF\n;; *) cat <<'EOF'\n${identities}\nEOF\n;; esac\n`)
  writeFileSync(join(bin, 'codesign'), `#!/bin/sh\necho "codesign $*" >> "${log}"\ncase " $* " in *" -dv "*) echo "TeamIdentifier=${env.STUB_TEAM ?? 'not set'}" >&2;; esac\n`)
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
      expect(r.out).toContain('未找到可用的代码签名身份')
      expect(r.calls.some((c) => c.includes('--sign -'))).toBe(true)
      expect(r.code).toBe(0)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  const APPLE = '  1) 1111AAAA2222BBBB3333CCCC4444DDDD5555EEEE "Apple Development: Someone (TEAM123)"\n  2) 9999 "Apple Development: Other (TEAM999)"'
  const LOCAL = '  3) ABCDEF "Flagship Local Signing"'
  const signCalls = (r: { calls: string[] }): string[] => r.calls.filter((c) => c.startsWith('codesign') && c.includes('--sign'))

  it(
    '身份选择 1：FLAGSHIP_SIGN_IDENTITY 指定的 SHA-1 优先于 Apple Development',
    () => {
      const r = run(`${APPLE}\n${LOCAL}`, { FLAGSHIP_SIGN_IDENTITY: '9999' })
      expect(signCalls(r)[0]).toContain('--sign 9999 ')
      expect(r.out).toContain('Apple Development: Other (TEAM999)')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '身份选择 1b：指定的身份找不到时警告，继续按默认顺序（落到 Apple Development）',
    () => {
      const r = run(`${APPLE}\n${LOCAL}`, { FLAGSHIP_SIGN_IDENTITY: 'nonexistent' })
      expect(r.out).toContain('FLAGSHIP_SIGN_IDENTITY 指定的身份未在钥匙串中找到')
      expect(signCalls(r)[0]).toContain('--sign 1111AAAA2222BBBB3333CCCC4444DDDD5555EEEE ')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '身份选择 2：有有效的 Apple Development 时优先于自签名，取第一个并用 SHA-1 指定，日志写 TeamIdentifier',
    () => {
      const r = run(`${APPLE}\n${LOCAL}`, { STUB_TEAM: 'TEAM123' })
      expect(signCalls(r)).toHaveLength(1)
      expect(signCalls(r)[0]).toContain('--sign 1111AAAA2222BBBB3333CCCC4444DDDD5555EEEE ')
      expect(r.out).toContain('Apple Development: Someone (TEAM123)')
      expect(r.out).toContain('TeamIdentifier=TEAM123')
      expect(r.out).not.toContain('没有 Team ID')
      expect(r.code).toBe(0)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '身份选择 2b：Apple Development 证书无效（不在 -v 列表里）时不用，退回自签名并提示没有 Team ID',
    () => {
      const r = run(`${APPLE}\n${LOCAL}`, {}, LOCAL)
      expect(signCalls(r)[0]).toContain('--sign Flagship Local Signing')
      expect(r.out).toContain('没有 Team ID')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '身份选择 3：只有自签名证书：与之前一致',
    () => {
      const r = run(LOCAL)
      expect(signCalls(r)[0]).toContain('--sign Flagship Local Signing')
      expect(r.out).toContain('已用「Flagship Local Signing」签名')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '身份选择 4：什么都没有：ad-hoc 并警告（含 Apple Development 提示）',
    () => {
      const r = run('     0 valid identities found')
      expect(signCalls(r)[0]).toContain('--sign -')
      expect(r.out).toContain('Apple Development')
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})
