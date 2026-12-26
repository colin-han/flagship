import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFsFromVolume, Volume } from 'memfs'

/**
 * 普通测试的临时目录放在内存里（TK-576）：`tmpdir()` 指向 MEMORY_TMP，它下面的文件操作全部由 memfs 完成，
 * 消息数据库用 SQLite 的内存库。用例与被测代码照常 import `node:fs`，不用改写。
 *
 * MEMORY_TMP 在磁盘上不存在：没有接到内存里的访问、或以它为工作目录启动真实进程，都会直接报 ENOENT，不会悄悄写盘。
 * 要验证磁盘行为（崩溃恢复、数据库损坏等）的用例放进 real-process 组，见 vitest.config.ts。
 */
export const MEMORY_TMP = '/flagship-memory-tmp'

type AnyFn = (this: unknown, ...args: unknown[]) => unknown
type FnTable = Record<string, AnyFn>

const toPath = (p: unknown): string | undefined => {
  if (typeof p === 'string') return resolve(p)
  if (p instanceof URL) return p.protocol === 'file:' ? fileURLToPath(p) : undefined
  return Buffer.isBuffer(p) ? resolve(p.toString()) : undefined
}
export const inMemory = (p: unknown): boolean => {
  const s = toPath(p)
  return s !== undefined && (s === MEMORY_TMP || s.startsWith(`${MEMORY_TMP}/`))
}
/** memfs 的文件描述符从 2^31 - 1 往下分配，不会与系统的混淆 */
const isMemoryFd = (v: unknown): boolean => typeof v === 'number' && v > 0x4000_0000

/** memfs 把值为 undefined 的选项当成非法值，Node 当成没传 */
const cleanOptions = (args: readonly unknown[]): unknown[] =>
  args.map((a) => (a !== null && typeof a === 'object' && Object.getPrototypeOf(a) === Object.prototype ? Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined)) : a))

/** 第二个参数也是路径的函数：两边不在同一处时要跨文件系统搬运 */
const TWO_PATHS = new Set(['rename', 'copyFile', 'cp', 'link'])

/** 会在磁盘上留下改动的函数 */
const WRITES = new Set(['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rename', 'rm', 'rmdir', 'unlink', 'copyFile', 'cp', 'symlink', 'link', 'truncate', 'createWriteStream'])
const diskWrites: string[] = []
/** 取出并清空写到真实磁盘的操作，由 setup.ts 让用例失败 */
export const takeDiskWrites = (): string[] => diskWrites.splice(0)
function noteDiskWrite(name: string, args: readonly unknown[]): void {
  const opens = name === 'open' && typeof args[1] === 'string' && args[1] !== 'r'
  if (!opens && !WRITES.has(name)) return
  const path = toPath(name === 'symlink' || TWO_PATHS.has(name) ? args[1] : args[0])
  if (path !== undefined && !path.startsWith('/dev/')) diskWrites.push(`${name} ${path}`)
}

let installed = false

export function installMemoryTmp(): void {
  if (installed) return
  installed = true
  const volume = new Volume()
  const memory = createFsFromVolume(volume)
  memory.mkdirSync(MEMORY_TMP, { recursive: true })
  process.env.TMPDIR = MEMORY_TMP

  const real = { ...fs, promises: { ...fs.promises } }
  const sideOf = (p: unknown): typeof fs => (inMemory(p) ? (memory as unknown as typeof fs) : (real as unknown as typeof fs))

  /** 跨内存与磁盘的复制（如把仓库里的资源拷进临时目录）；同步完成，量很小 */
  const copyAcross = (from: string, to: string): void => {
    const src = sideOf(from)
    const dst = sideOf(to)
    const st = src.lstatSync(from)
    if (st.isDirectory()) {
      dst.mkdirSync(to, { recursive: true })
      for (const n of src.readdirSync(from)) copyAcross(join(from, n), join(to, n))
    } else if (st.isSymbolicLink()) dst.symlinkSync(src.readlinkSync(from), to)
    else {
      dst.writeFileSync(to, src.readFileSync(from))
      dst.chmodSync(to, st.mode & 0o777)
    }
  }
  const moveAcross = (name: string, a: unknown, b: unknown): void => {
    if (name === 'link') throw new Error('测试的内存临时目录不支持跨文件系统的硬链接')
    copyAcross(toPath(a) as string, toPath(b) as string)
    if (name === 'rename') sideOf(a).rmSync(toPath(a) as string, { recursive: true })
  }

  /** memfs 会让改名覆盖目录；系统不允许，而「写到一半失败」的用例正靠它触发 */
  const checkRename = (from: unknown, to: unknown): void => {
    const kind = (p: unknown): 'dir' | 'file' | undefined => {
      const st = memory.lstatSync(toPath(p) as string, { throwIfNoEntry: false })
      return st && (st.isDirectory() ? 'dir' : 'file')
    }
    const [a, b] = [kind(from), kind(to)]
    const code = a === 'file' && b === 'dir' ? 'EISDIR' : a === 'dir' && b === 'file' ? 'ENOTDIR' : a === 'dir' && b === 'dir' && memory.readdirSync(toPath(to) as string).length > 0 ? 'ENOTEMPTY' : undefined
    if (code) throw Object.assign(new Error(`${code}: rename '${String(from)}' -> '${String(to)}'`), { code, syscall: 'rename' })
  }

  const usesMemory = (args: readonly unknown[]): boolean => inMemory(args[0]) || isMemoryFd(args[0])
  /** 符号链接的第一个参数是目标，第二个才是要创建的路径 */
  const target = (name: string, args: readonly unknown[]): boolean => (name === 'symlink' ? inMemory(args[1]) : usesMemory(args))
  const crosses = (name: string, args: readonly unknown[]): boolean => TWO_PATHS.has(name) && inMemory(args[0]) !== inMemory(args[1])

  const patch = (table: FnTable, fake: FnTable, style: 'sync' | 'callback' | 'promise'): void => {
    for (const key of Object.keys(table)) {
      const original = table[key]
      const replacement = fake[key]
      if (typeof original !== 'function' || typeof replacement !== 'function' || /^[A-Z_]/.test(key)) continue
      const name = key.replace(/Sync$/, '')
      const wrapped: AnyFn = function (this: unknown, ...args) {
        if (crosses(name, args)) {
          if (!inMemory(args[1])) noteDiskWrite(name, args)
          if (style === 'sync') return moveAcross(name, args[0], args[1])
          const done = args.at(-1) as (err: unknown) => void
          const work = Promise.resolve().then(() => moveAcross(name, args[0], args[1]))
          return style === 'promise' ? work : void work.then(() => done(null), done)
        }
        if (name === 'rename' && usesMemory(args)) {
          try {
            checkRename(args[0], args[1])
          } catch (e) {
            if (style === 'sync') throw e
            return style === 'promise' ? Promise.reject(e as Error) : void (args.at(-1) as (err: unknown) => void)(e)
          }
        }
        if (target(name, args)) return replacement.apply(fake, cleanOptions(args))
        noteDiskWrite(name, args)
        return original.apply(this, args)
      }
      table[key] = Object.assign(wrapped, original) // 保留 realpath.native 等附带属性
      const native = (original as { native?: AnyFn }).native
      if (native) Object.assign(table[key], { native: function (this: unknown, ...args: unknown[]) { return usesMemory(args) ? replacement.apply(fake, args) : native.apply(this, args) } })
    }
  }
  const table = fs as unknown as FnTable
  const fake = memory as unknown as FnTable
  const isSync = (k: string): boolean => k.endsWith('Sync')
  const pick = (t: FnTable, f: (k: string) => boolean): FnTable => Object.fromEntries(Object.entries(t).filter(([k, v]) => typeof v === 'function' && f(k)))
  for (const [filter, style] of [[isSync, 'sync'], [(k: string) => !isSync(k), 'callback']] as const) {
    const part = pick(table, filter)
    patch(part, fake, style)
    Object.assign(table, part)
  }
  patch(fs.promises as unknown as FnTable, memory.promises as unknown as FnTable, 'promise')

  installMemorySqlite(memory as unknown as typeof fs)
  syncBuiltinESMExports()
}

const DB_MARK = 'flagship-memory-db:'

/**
 * 内存临时目录里的 SQLite 文件：文件内容只是一个编号，数据在同名的共享内存库里，所以改名、删除、判断存在都照常。
 * 复制得到的是同一个库而不是快照，需要快照语义的用例（损坏、恢复备份）要用真实磁盘。
 */
function installMemorySqlite(memory: typeof fs): void {
  const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const Real = sqlite.DatabaseSync
  /** 共享内存库在最后一个连接关闭时消失：留一个连接，直到文件被删 */
  const anchors = new Map<string, { db: InstanceType<typeof Real>; path: string }>()
  const uri = (id: string): string => `file:flagship-${id}?mode=memory&cache=shared`

  const release = (): void => {
    for (const [id, a] of anchors) {
      // 文件不在原处且所在目录也没了，才算用例清理完毕（改名后目录还在）
      if (memory.existsSync(resolve(a.path, '..'))) continue
      a.db.close()
      anchors.delete(id)
    }
  }
  class MemoryBackedDatabase extends Real {
    constructor(path: string | Buffer | URL, options?: import('node:sqlite').DatabaseSyncOptions) {
      const rest = options ? [options] : []
      if (!inMemory(path)) {
        super(path, ...rest)
        return
      }
      const file = toPath(path) as string
      if (options?.readOnly && !memory.existsSync(file)) throw new Error('unable to open database file')
      let mark = memory.existsSync(file) ? memory.readFileSync(file, 'utf8') : ''
      if (mark !== '' && !mark.startsWith(DB_MARK)) throw new Error('file is not a database')
      if (mark === '') {
        release()
        // 各测试线程共用一个进程的内存库，编号必须全局唯一
        const id = randomUUID()
        anchors.set(id, { db: new Real(uri(id)), path: file })
        mark = DB_MARK + id
        memory.writeFileSync(file, mark)
      }
      super(uri(mark.slice(DB_MARK.length)), ...rest)
    }
  }
  sqlite.DatabaseSync = MemoryBackedDatabase
}
