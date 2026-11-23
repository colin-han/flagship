import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnvLocal } from './modelProvider'

/** 加解密实现：生产环境由 Electron safeStorage（macOS 钥匙串）提供，测试注入假实现。 */
export interface SecretCipher {
  isAvailable(): boolean
  encrypt(plain: string): Buffer
  decrypt(data: Buffer): string
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/
const FILE = 'secrets.json'
const LEGACY = '.env.local'

interface SecretFile {
  version: 1
  /** 变量名 → base64(密文)；磁盘上没有明文 */
  entries: Record<string, string>
}

/**
 * 密钥库（D-31 / TK-198）：profile 的 token 类变量加密后存在数据目录的 secrets.json（权限 0600）。
 * safeStorage 不可用时读写都明确报错，绝不退回明文。旧的 `.env.local` 在首次读取时自动导入，成功后改名 `.env.local.migrated`。
 */
export class SecretStore {
  constructor(
    private readonly dataDir: string,
    private readonly cipher: SecretCipher | undefined,
    private readonly log: (msg: string) => void = () => undefined,
    /** 文件名（默认 secrets.json）；手机远程的密钥单独存一个文件（remote-secrets.json），不混进 profile 密钥 */
    private readonly fileName: string = FILE
  ) {}

  private get file(): string {
    return join(this.dataDir, this.fileName)
  }

  /** 只有默认的 profile 密钥库才导入旧 .env.local。 */
  private get migrates(): boolean {
    return this.fileName === FILE
  }

  get legacyPath(): string {
    return join(this.dataDir, LEGACY)
  }

  /** 加密是否可用（false 时设置页提示用户） */
  available(): boolean {
    try {
      return this.cipher?.isAvailable() ?? false
    } catch {
      return false
    }
  }

  private requireCipher(): SecretCipher {
    if (!this.cipher || !this.available()) throw new Error('系统密钥加密（钥匙串 safeStorage）不可用，无法读写密钥；请检查系统钥匙串后重试')
    return this.cipher
  }

  private readFile(): SecretFile {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<SecretFile>
      return { version: 1, entries: raw.entries && typeof raw.entries === 'object' ? { ...raw.entries } : {} }
    } catch {
      return { version: 1, entries: {} }
    }
  }

  private writeFile(data: SecretFile): void {
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 })
    renameSync(tmp, this.file)
    try {
      chmodSync(this.file, 0o600)
    } catch {
      /* 非 POSIX 文件系统 */
    }
  }

  /** 把旧 .env.local 导入密钥库（库里已有同名键则以库为准）；失败不改名，下次再试。 */
  private migrate(): void {
    if (!this.migrates || !existsSync(this.legacyPath) || !this.available()) return
    try {
      const legacy = parseEnvLocal(readFileSync(this.legacyPath, 'utf8'))
      const cipher = this.requireCipher()
      const data = this.readFile()
      for (const [k, v] of Object.entries(legacy)) {
        if (KEY_RE.test(k) && v !== '' && data.entries[k] === undefined) data.entries[k] = cipher.encrypt(v).toString('base64')
      }
      this.writeFile(data)
      renameSync(this.legacyPath, `${this.legacyPath}.migrated`)
      this.log(`[密钥] 已把 .env.local 的 ${Object.keys(legacy).length} 个变量导入密钥库，并改名为 .env.local.migrated`)
    } catch (e) {
      this.log(`[密钥] 迁移 .env.local 失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** 全部密钥（变量名 → 值）；密钥库不可用时返回空对象（resolveProfile 会报缺哪些键）。 */
  getAll(): Record<string, string> {
    this.migrate()
    if (!this.available()) return {}
    const cipher = this.requireCipher()
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(this.readFile().entries)) {
      try {
        out[k] = cipher.decrypt(Buffer.from(v, 'base64'))
      } catch {
        this.log(`[密钥] 解密 ${k} 失败（密钥库可能来自别的机器 / 钥匙串条目），请在设置页重新填写`)
      }
    }
    return out
  }

  /** 已配置的变量名（不含值），按字母序。 */
  keys(): string[] {
    return Object.keys(this.getAll()).sort()
  }

  /** 写入 / 覆盖若干密钥。 */
  set(entries: Record<string, string>): void {
    for (const [k, v] of Object.entries(entries)) {
      if (!KEY_RE.test(k)) throw new Error(`变量名 ${k} 不合法`)
      if (v === '') throw new Error(`${k} 的值不能为空`)
    }
    const cipher = this.requireCipher()
    this.migrate()
    const data = this.readFile()
    for (const [k, v] of Object.entries(entries)) data.entries[k] = cipher.encrypt(v).toString('base64')
    this.writeFile(data)
  }

  /** 删除若干密钥（不存在的忽略）；不需要解密，钥匙串不可用时也能删。 */
  delete(keys: readonly string[]): void {
    const data = this.readFile()
    let changed = false
    for (const k of keys) {
      if (data.entries[k] !== undefined) {
        delete data.entries[k]
        changed = true
      }
    }
    if (changed) this.writeFile(data)
  }
}
