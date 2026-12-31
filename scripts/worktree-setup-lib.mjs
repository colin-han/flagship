// 本仓库 worktree 的依赖准备（TK-652 / D-157）：从主工作目录用 clonefile(2) 克隆 node_modules，再 yarn install。
// 只用 node 内置模块（新 worktree 里还没有 node_modules）。进程、clonefile、时钟都由调用方注入，测试不启动进程。
import { link, lstat, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export const LOCK_NAME = 'flagship-worktree-setup.lock'
const BACKUP_PREFIX = '.flagship-old-node_modules-'
/** 克隆后要删掉的缓存：里面是按主工作目录路径生成的内容 */
const DROP_AFTER_CLONE = ['.vitest-cache', '.vite']

const message = (e) => (e instanceof Error ? e.message : String(e))
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** 信号触发时 reject；先建好，等待期间的 sleep 与它赛跑，Ctrl-C 不用等到下一次轮询。 */
const abortedPromise = (signal) =>
  new Promise((_, reject) => {
    if (!signal) return
    if (signal.aborted) reject(new Error('被中断'))
    else signal.addEventListener('abort', () => reject(new Error('被中断')), { once: true })
  })

/** `git worktree list --porcelain` 里检出 branch 的目录；没有返回 undefined。 */
export function findCheckout(porcelain, branch) {
  for (const block of porcelain.split(/\n\n+/)) {
    const lines = block.split('\n')
    if (!lines.includes(`branch refs/heads/${branch}`) || lines.some((l) => l.startsWith('prunable'))) continue
    const first = lines.find((l) => l.startsWith('worktree '))
    if (first) return first.slice('worktree '.length)
  }
  return undefined
}

/** 正在使用 dir 的进程：打开着里面的文件（lsof，含 cwd 与映射的二进制），或命令行里带着它。 */
export async function processesUsing(dir, deps) {
  const inside = (p) => p === dir || p.startsWith(`${dir}/`)
  const pids = new Set()
  const open = await deps.run(['lsof', '-n', '-P', '-w', '-F', 'pn'], { capture: true })
  // lsof 读不到个别进程时退出码是 1，但照常输出；一个字都没有才算检查失败
  if (open.stdout === '') throw new Error('无法检查是否有进程在使用（lsof 没有输出）')
  let pid = 0
  for (const line of open.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && inside(line.slice(1))) pids.add(pid)
  }
  const ps = await deps.run(['ps', '-axo', 'pid=,command='], { capture: true })
  if (ps.code !== 0) throw new Error('无法检查是否有进程在使用（ps 失败）')
  for (const line of ps.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (m && m[2].includes(`${dir}/`)) pids.add(Number(m[1]))
  }
  pids.delete(deps.pid)
  return [...pids].sort((a, b) => a - b)
}

/**
 * 拿锁排队。锁文件带持有者 pid：先写临时文件再 link 过去，锁一出现就带内容。
 * 持有者已退出时接管（rename 只有一个人能成功）。超时返回 undefined。
 */
export async function acquireLock(file, deps, { waitMs, pollMs }) {
  const token = `${deps.pid}-${deps.now()}-${Math.random().toString(36).slice(2, 8)}`
  const mine = JSON.stringify({ pid: deps.pid, token })
  const temp = `${file}.${token}`
  await writeFile(temp, mine)
  const deadline = deps.now() + waitMs
  const aborted = abortedPromise(deps.signal)
  aborted.catch(() => undefined)
  let told = false
  try {
    for (;;) {
      if (deps.signal?.aborted) throw new Error('被中断')
      try {
        await link(temp, file)
        return async () => {
          if ((await readFile(file, 'utf8').catch(() => '')) === mine) await unlink(file).catch(() => undefined)
        }
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
      const held = await readFile(file, 'utf8').catch(() => undefined)
      if (held === undefined) continue
      let holder
      try {
        holder = JSON.parse(held).pid
      } catch {
        holder = undefined
      }
      if (!Number.isInteger(holder) || !deps.isAlive(holder)) {
        const stale = `${temp}.stale`
        const moved = await rename(file, stale).then(
          () => true,
          () => false
        )
        if (!moved) continue
        // 判断与改名之间别人可能已经接管：改走的不是刚才那把过期锁就放回去
        if ((await readFile(stale, 'utf8')) !== held) await link(stale, file).catch(() => undefined)
        else deps.log(`接管已退出进程（pid ${holder ?? '未知'}）留下的锁`)
        await unlink(stale)
        continue
      }
      if (deps.now() >= deadline) return undefined
      if (!told) deps.log(`另一个初始化正在运行（pid ${holder}），排队等待`)
      told = true
      await Promise.race([deps.sleep(pollMs), aborted])
    }
  } finally {
    await unlink(temp).catch(() => undefined)
  }
}

/**
 * 主流程。返回 { code, cloned, reason }：cloned = 本次的 node_modules 来自克隆；reason = 没有克隆的原因。
 * deps：run(argv, { cwd, capture }) → { code, stdout }、clonefile(src, dst)、isAlive、now、sleep、log、
 * pid、platform、env、yarn（argv 数组）、signal（中断）。
 */
export async function setupWorktree({ cwd, replace = false }, deps) {
  const throwIfAborted = () => {
    if (deps.signal?.aborted) throw new Error('被中断')
  }
  const step = async (name, fn) => {
    throwIfAborted()
    const started = deps.now()
    try {
      return await fn()
    } finally {
      deps.log(`${name}（用时 ${((deps.now() - started) / 1000).toFixed(1)} 秒）`)
    }
  }
  const git = async (dir, ...args) => {
    const r = await deps.run(['git', ...args], { cwd: dir, capture: true })
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} 失败（退出码 ${r.code}）`)
    return r.stdout.replace(/\n$/, '')
  }
  const yarn = async (dir, ...args) => {
    const r = await deps.run([...deps.yarn, ...args], { cwd: dir })
    throwIfAborted()
    if (r.code !== 0) throw new Error(`yarn ${args.join(' ')} 失败（退出码 ${r.code}）`)
  }
  const install = (dir, name) => step(name, () => yarn(dir, 'install', '--immutable'))

  const worktree = await realpath(await git(cwd, 'rev-parse', '--show-toplevel'))
  const commonDir = await git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  const modules = join(worktree, 'node_modules')
  const branch = deps.env.FLAGSHIP_MAIN_BRANCH || 'develop'
  const found = findCheckout(await git(cwd, 'worktree', 'list', '--porcelain'), branch)
  const source = found === undefined ? undefined : await realpath(found).catch(() => undefined)

  const plain = async (reason) => {
    deps.log(`照常安装，不克隆：${reason}`)
    await install(worktree, '在 worktree 里安装依赖')
    return { code: 0, cloned: false, reason }
  }

  /** 主工作目录先装好依赖；返回可克隆的 node_modules 路径。只允许改动被忽略的文件。 */
  const prepareSource = async () => {
    const before = await git(source, 'status', '--porcelain')
    await install(source, '更新主工作目录的依赖')
    if ((await git(source, 'status', '--porcelain')) !== before) throw new Error('主工作目录安装后 git status 有变化，请检查主工作目录')
    const from = join(source, 'node_modules')
    const info = await lstat(from)
    if (!info.isDirectory()) throw new Error(`${from} 不是目录`)
    if (info.dev !== (await stat(worktree)).dev) throw new Error('主工作目录与 worktree 不在同一个卷上')
    return from
  }

  /** 把 from 整个克隆成 worktree 的 node_modules（调用前它不存在）；失败时删掉半截的。 */
  const clone = (from) =>
    step('克隆 node_modules', async () => {
      try {
        await deps.clonefile(from, modules)
        for (const name of DROP_AFTER_CLONE) await rm(join(modules, name), { recursive: true, force: true })
        throwIfAborted()
      } catch (e) {
        await rm(modules, { recursive: true, force: true })
        throw e
      }
    })

  const cannotClone = () => {
    if (deps.platform !== 'darwin') return '不是 macOS'
    if (source === undefined) return `没有找到检出 ${branch} 的目录`
    return undefined
  }

  const run = async () => {
    const info = await lstat(modules).catch(() => undefined)
    if (info?.isSymbolicLink()) throw new Error(`${modules} 是符号链接，不处理`)

    // 上次 --replace 被强行结束时旧目录还在 worktree 外：原位空着就移回去，否则只提示（不删不是这次移走的目录）。
    // 名字必须严格是 <前缀><本 worktree 名>-<pid>-<时间戳>，免得 worker 认领到 worker-glm 的备份；pid 还在运行就不动它。
    const backupRe = new RegExp(`^${escapeRegExp(`${BACKUP_PREFIX}${basename(worktree)}`)}-(\\d+)-(\\d+)$`)
    const leftovers = (await readdir(dirname(worktree))).flatMap((name) => {
      const m = backupRe.exec(name)
      return m ? [{ name, pid: Number(m[1]) }] : []
    })
    let present = info !== undefined
    for (const { name, pid } of leftovers) {
      const path = join(dirname(worktree), name)
      if (deps.isAlive(pid)) {
        deps.log(`发现上次替换留下的目录，它的进程（pid ${pid}）还在运行，没有动它：${path}`)
        continue
      }
      if (!present) {
        await rename(path, modules)
        present = true
        deps.log(`恢复上次没做完的替换留下的旧 node_modules：${path}`)
      } else deps.log(`发现上次替换留下的目录，确认不需要后可手动删除：${path}`)
    }

    if (!present) {
      const why = cannotClone()
      if (why) return plain(why)
      try {
        await clone(await prepareSource())
      } catch (e) {
        throwIfAborted()
        return plain(message(e))
      }
      try {
        await install(worktree, '在 worktree 里安装依赖')
      } catch (e) {
        await rm(modules, { recursive: true, force: true })
        throwIfAborted()
        return plain(`克隆后安装失败：${message(e)}`)
      }
      deps.log('完成：node_modules 来自克隆')
      return { code: 0, cloned: true }
    }

    if (!replace) return plain('已有 node_modules（要替换请带 --replace）')
    const why = cannotClone()
    if (why) return plain(why)
    const users = await step('检查是否有进程在使用 node_modules', () => processesUsing(modules, deps))
    if (users.length > 0) throw new Error(`有进程正在使用 ${modules}，没有替换。pid：${users.join(' ')}`)
    const from = await prepareSource()
    throwIfAborted()
    const backup = join(dirname(worktree), `${BACKUP_PREFIX}${basename(worktree)}-${deps.pid}-${deps.now()}`)
    await rename(modules, backup)
    try {
      await clone(from)
      await install(worktree, '在 worktree 里安装依赖')
      await step('类型检查', () => yarn(worktree, 'typecheck'))
    } catch (e) {
      await rm(modules, { recursive: true, force: true })
      await rename(backup, modules)
      deps.log('替换没有完成，已把原来的 node_modules 移回原位')
      throw e
    }
    // 先改成不会被当成「没做完」的名字再删，删到一半被结束也不会把残缺的目录移回去
    const trash = `${dirname(worktree)}/.flagship-trash-${basename(backup)}`
    await rename(backup, trash)
    await step('删除旧的 node_modules', () => rm(trash, { recursive: true, force: true }))
    deps.log('完成：node_modules 已换成克隆的')
    return { code: 0, cloned: true }
  }

  try {
    const inMainWorkDir = deps.env.FLAGSHIP_INTEGRATION === '1' || source === worktree
    const seconds = (value, fallback) => (value === undefined || value === '' ? fallback : Number(value))
    const release = await step('排队', () =>
      acquireLock(join(commonDir, LOCK_NAME), deps, {
        waitMs: seconds(deps.env.FLAGSHIP_SETUP_LOCK_WAIT, 600) * 1000,
        pollMs: seconds(deps.env.FLAGSHIP_SETUP_LOCK_POLL, 1) * 1000
      })
    )
    if (!release) return await plain('等锁超时')
    try {
      if (inMainWorkDir) return await plain('当前目录是主工作目录')
      return await run()
    } finally {
      await release()
    }
  } catch (e) {
    deps.log(`失败：${message(e)}`)
    return { code: 1, cloned: false, reason: message(e) }
  }
}

/** clonefile(2) 一次克隆整个目录（cp -c -R 是逐个文件克隆，要几分钟）。node 没有这个接口，借 python3。 */
export const CLONEFILE_PY = [
  'import ctypes, os, sys',
  'lib = ctypes.CDLL(None, use_errno=True)',
  'if lib.clonefile(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 0) != 0:',
  '    sys.exit("clonefile: " + os.strerror(ctypes.get_errno()))'
].join('\n')
