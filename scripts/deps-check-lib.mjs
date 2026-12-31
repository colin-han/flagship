// 合并检查开始前的依赖核对（TK-720）：已安装的依赖是否还对应当前的 yarn.lock、package.json、patches/。
//
// 依据是内容，不是修改时间（切分支会改时间，clonefile 会保留旧时间）：
// - 指纹：yarn.lock、package.json、patches/ 下每个文件的名字与内容的哈希；
// - 安装记录：node_modules/.flagship-deps，安装成功后写入指纹，以及当时 node_modules/.yarn-state.yml（yarn berry 的安装状态）的修改时间。
//   后者用来发现「记录之后又有人手动 yarn install 过」：那时 node_modules 已变，记录不能再说明它的状态。
// 没有记录、指纹不同、记录里的时间对不上，都要安装；安装失败就停下，不带着旧依赖往下跑。
// 从主工作目录克隆来的 node_modules 会带着它的记录；指纹相同时说明依赖就是对的，不必重装。
import { createHash } from 'node:crypto'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const RECORD_NAME = '.flagship-deps'
const INTEGRITY_NAME = '.yarn-state.yml'

/** 读文件系统的最小接口（测试里换成假的）。读不到的文件按不存在处理。 */
export const realFs = {
  readFile: (p) => readFile(p),
  readdir: (p) => readdir(p),
  stat: (p) => stat(p),
  writeFile: (p, s) => writeFile(p, s)
}

/** 依赖的指纹：yarn.lock、package.json、patches/ 下的文件（按名字排序）。 */
export async function dependencyFingerprint(root, fs = realFs) {
  const hash = createHash('sha256')
  for (const f of ['yarn.lock', 'package.json']) {
    hash.update(`${f}\0`)
    hash.update((await fs.readFile(join(root, f)).catch(() => '')).toString())
    hash.update('\0')
  }
  const patches = await fs.readdir(join(root, 'patches')).catch(() => [])
  for (const name of [...patches].sort()) {
    hash.update(`patches/${name}\0`)
    hash.update((await fs.readFile(join(root, 'patches', name)).catch(() => '')).toString())
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** 当前 node_modules 的安装状态文件（.yarn-state.yml）修改时间；没有时为 null。 */
async function integrityMtime(root, fs) {
  const s = await fs.stat(join(root, 'node_modules', INTEGRITY_NAME)).catch(() => undefined)
  return s ? s.mtimeMs : null
}

/**
 * 核对依赖。返回：
 * - { ok: true, installed: false }：一致，直接继续；
 * - { ok: true, installed: true, reason }：已重新安装；
 * - { ok: false, reason, output }：安装失败，调用方应停下。
 * install() 执行 `yarn install --immutable`，返回 { ok, output }。
 */
export async function checkDependencies(root, { install, fs = realFs, fingerprint = dependencyFingerprint } = {}) {
  const fp = await fingerprint(root, fs)
  const mtime = await integrityMtime(root, fs)
  const recordText = await fs.readFile(join(root, 'node_modules', RECORD_NAME)).catch(() => undefined)
  const record = parseRecord(recordText)
  if (record && record.fingerprint === fp && record.integrity === mtime && mtime !== null) return { ok: true, installed: false }
  const reason = !record ? '还没有安装记录' : record.fingerprint !== fp ? '依赖与 yarn.lock / package.json / patches/ 不一致' : '依赖在上次记录之后又被改动过'
  const r = await install()
  if (!r.ok) return { ok: false, reason, output: r.output }
  // 写记录失败只影响下次要不要重装，不能让这次检查失败
  const next = await integrityMtime(root, fs)
  await fs.writeFile(join(root, 'node_modules', RECORD_NAME), JSON.stringify({ fingerprint: fp, integrity: next })).catch(() => undefined)
  return { ok: true, installed: true, reason }
}

function parseRecord(text) {
  if (text === undefined) return undefined
  try {
    const v = JSON.parse(text)
    return typeof v?.fingerprint === 'string' && (typeof v?.integrity === 'number' || v?.integrity === null) ? v : undefined
  } catch {
    return undefined
  }
}
