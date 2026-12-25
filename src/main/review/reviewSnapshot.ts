import { execBounded, type BoundedExecError } from '../proc/boundedExec'
import { countChanges } from '../../shared/review/lineDiff'
import { DEFAULT_TEST_PATTERNS, groupOfPath } from '../../shared/review/reviewDiff'
import type { ReviewFile } from '../../shared/review/types'
import { recordExec } from '../execStats'

/**
 * 审查讨论一个版本的改动内容（docs/requirements/quick-change.md §3）：只读 git 对象，不读任何工作区，
 * 所以目标分支检出在哪里、有没有检出都不影响结果。
 */

/** 执行 git 返回原始字节；失败抛错。 */
export type GitBytes = (repo: string, args: readonly string[]) => Promise<Buffer>

const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER = 32 * 1024 * 1024

export const realGitBytes: GitBytes = async (cwd, args) => {
  recordExec(`git:${args[0] ?? ''}`)
  try {
    return (await execBounded('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, encoding: 'buffer', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } })).stdout
  } catch (e) {
    const err = e as BoundedExecError<Buffer>
    throw new Error(err.stderr?.toString('utf8').trim() || err.message, { cause: e })
  }
}

/** 单个文件的大小上限：文本 1 MB、图片 5 MB；超过只写原因。 */
export const REVIEW_TEXT_LIMIT = 1024 * 1024
export const REVIEW_IMAGE_LIMIT = 5 * 1024 * 1024
/** 一个版本最多多少个文件。 */
export const REVIEW_MAX_FILES = 200

const IMAGE_MIME: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml' }
const NO_OBJECT = /^0+$/
const SUBMODULE = '160000'

export interface RawChange {
  oldMode: string
  newMode: string
  oldOid: string
  newOid: string
  /** A / M / D / R / T */
  status: string
  path: string
  oldPath?: string
}

/** 解析 `git diff-tree -r -M -z --raw --no-abbrev`：文件名原样（含空格、引号、换行）。 */
export function parseRawDiff(out: string): RawChange[] {
  const parts = out.split('\0')
  const list: RawChange[] = []
  for (let i = 0; i < parts.length; ) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(parts[i] as string)
    if (!m) {
      i++
      continue
    }
    const [, oldMode, newMode, oldOid, newOid, status] = m as unknown as [string, string, string, string, string, string]
    const renamed = status === 'R' || status === 'C'
    const first = parts[i + 1] ?? ''
    list.push(renamed ? { oldMode, newMode, oldOid, newOid, status, path: parts[i + 2] ?? '', oldPath: first } : { oldMode, newMode, oldOid, newOid, status, path: first })
    i += renamed ? 3 : 2
  }
  return list
}

/** 二进制：开头 8000 字节里有 NUL（与 git 同一判断），或不是合法的 UTF-8（按文本显示会丢内容）。 */
function decodeText(data: Buffer): string | undefined {
  if (data.subarray(0, 8000).includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  } catch {
    return undefined
  }
}

const mb = (n: number): string => `${Math.round(n / 1024 / 1024)} MB`

export interface ReviewSnapshot {
  base: string
  head: string
  files: ReviewFile[]
}

/** 读取 branch 相对 target 的改动（从两者的分叉点算起，target 后来的新提交不算进来）。 */
export async function readReviewSnapshot(git: GitBytes, repo: string, target: string, branch: string, testPatterns: readonly string[] = DEFAULT_TEST_PATTERNS): Promise<ReviewSnapshot> {
  const line = async (args: readonly string[]): Promise<string> => (await git(repo, args)).toString('utf8').trim()
  const commitOf = (name: string): Promise<string> =>
    line(['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`]).catch(() => {
      throw new Error(`分支 ${name} 不存在`)
    })
  const head = await commitOf(branch)
  const base = await line(['merge-base', await commitOf(target), head]).catch(() => {
    throw new Error(`分支 ${branch} 与 ${target} 没有共同的历史`)
  })
  const changes = parseRawDiff((await git(repo, ['diff-tree', '-r', '-M', '-z', '--raw', '--no-abbrev', base, head])).toString('utf8'))
  if (changes.length > REVIEW_MAX_FILES) throw new Error(`改动了 ${changes.length} 个文件，超过审查讨论的上限 ${REVIEW_MAX_FILES} 个`)
  const files: ReviewFile[] = []
  for (const c of changes) files.push(await readFile(git, repo, c, testPatterns))
  return { base, head, files }
}

async function readFile(git: GitBytes, repo: string, c: RawChange, testPatterns: readonly string[]): Promise<ReviewFile> {
  const exists = { old: !NO_OBJECT.test(c.oldOid), new: !NO_OBJECT.test(c.newOid) }
  const mime = IMAGE_MIME[(c.path.split('.').pop() ?? '').toLowerCase()]
  const limit = mime ? REVIEW_IMAGE_LIMIT : REVIEW_TEXT_LIMIT
  const notes: string[] = []
  if (exists.old && exists.new && c.oldMode !== c.newMode) notes.push(`文件权限或类型 ${c.oldMode} → ${c.newMode}`)
  const file: ReviewFile = {
    path: c.path,
    ...(c.oldPath !== undefined ? { oldPath: c.oldPath } : {}),
    change: c.status === 'A' || c.status === 'C' ? 'added' : c.status === 'D' ? 'deleted' : c.status === 'R' ? 'renamed' : 'modified',
    group: groupOfPath(c.path, testPatterns),
    kind: 'text',
    ...(exists.old ? { oldId: `${c.oldMode}:${c.oldOid}` } : {}),
    ...(exists.new ? { newId: `${c.newMode}:${c.newOid}` } : {}),
    added: 0,
    removed: 0
  }
  /** 子模块没有内容可读，显示它指向的提交 */
  const read = async (mode: string, oid: string): Promise<Buffer | 'large'> => {
    if (mode === SUBMODULE) return Buffer.from(`子模块提交 ${oid}\n`)
    if (Number((await git(repo, ['cat-file', '-s', oid])).toString('utf8')) > limit) return 'large'
    return git(repo, ['cat-file', 'blob', oid])
  }
  const oldData = exists.old ? await read(c.oldMode, c.oldOid) : undefined
  const newData = exists.new ? await read(c.newMode, c.newOid) : undefined
  if (oldData === 'large' || newData === 'large') {
    file.kind = 'large'
    notes.push(`文件超过 ${mb(limit)}，不显示内容`)
  } else {
    const oldText = oldData && decodeText(oldData)
    const newText = newData && decodeText(newData)
    const isText = (oldData === undefined || oldText !== undefined) && (newData === undefined || newText !== undefined)
    if (mime) {
      file.kind = 'image'
      if (oldData) file.oldImage = `data:${mime};base64,${oldData.toString('base64')}`
      if (newData) file.newImage = `data:${mime};base64,${newData.toString('base64')}`
    } else if (!isText) file.kind = 'binary'
    if (isText && (!mime || mime === IMAGE_MIME['svg'])) {
      if (oldText !== undefined) file.oldText = oldText
      if (newText !== undefined) file.newText = newText
      Object.assign(file, countChanges(oldText, newText))
    }
  }
  if (notes.length > 0) file.note = notes.join('；')
  return file
}
