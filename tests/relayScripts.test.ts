import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from './helpers/timeouts'

/** 中继部署脚本（TK-265）：管理口令生成脚本的输出格式、写文件权限、不覆盖已有文件。真实 bash 进程，在 real-process 组运行。 */

const script = join(__dirname, '..', 'relay', 'gen-admin-token.sh')

describe('relay/gen-admin-token.sh', () => {
  it(
    '打印 43 字符 base64url 口令，两次不同；写文件时权限 600，已存在则拒绝覆盖',
    async () => {
      const a = execFileSync('bash', [script], { encoding: 'utf8' }).trim()
      const b = execFileSync('bash', [script], { encoding: 'utf8' }).trim()
      expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(a).not.toBe(b)
      const dir = await mkdtemp(join(tmpdir(), 'fs-relay-token-'))
      try {
        const file = join(dir, 'admin-token')
        execFileSync('bash', [script, file], { encoding: 'utf8' })
        expect((await stat(file)).mode & 0o777).toBe(0o600)
        expect((await readFile(file, 'utf8')).trim()).toMatch(/^[A-Za-z0-9_-]{43}$/)
        expect(() => execFileSync('bash', [script, file], { stdio: 'pipe' })).toThrow()
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})
