import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { ClaudeMemoryFile, ClaudeMemoryView } from '../../shared/ipc'

/** Claude Code 的项目目录名：把绝对路径里所有非字母数字字符换成 `-`。 */
export function claudeProjectSlug(absPath: string): string {
  return absPath.replace(/[^A-Za-z0-9]/g, '-')
}

/** 某 git 主仓库根对应的自动 memory 目录（所有 worktree 会话共用）。 */
export function claudeMemoryDir(repoRoot: string, home: string = homedir()): string {
  return path.join(home, '.claude', 'projects', claudeProjectSlug(repoRoot), 'memory')
}

/** `git rev-parse --path-format=absolute --git-common-dir` 的输出 → 主仓库根（`.git` 的父目录）。 */
export function repoRootFromCommonDir(commonDir: string): string {
  const d = commonDir.trim().replace(/[\\/]+$/, '')
  return path.basename(d) === '.git' ? path.dirname(d) : d
}

const unquote = (v: string): string => v.trim().replace(/^(['"])(.*)\1$/, '$2')

/** 解析单个 memory 文件：可选 frontmatter（name / description / metadata.type），其余为正文。 */
export function parseMemoryFile(fileName: string, raw: string): Omit<ClaudeMemoryFile, 'mtime'> {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!m) return { file: fileName, name: fileName.replace(/\.md$/i, ''), body: text.trim() }
  let name: string | undefined
  let description: string | undefined
  let type: string | undefined
  for (const line of (m[1] ?? '').split(/\r?\n/)) {
    const kv = /^\s*([A-Za-z_]+):\s*(.*)$/.exec(line)
    if (!kv) continue
    const [, key, val] = kv
    if (val === undefined || val.trim() === '') continue
    if (key === 'name') name = unquote(val)
    else if (key === 'description') description = unquote(val)
    else if (key === 'type') type = unquote(val)
  }
  return {
    file: fileName,
    name: name ?? fileName.replace(/\.md$/i, ''),
    ...(description !== undefined ? { description } : {}),
    ...(type !== undefined ? { type } : {}),
    body: text.slice(m[0].length).trim()
  }
}

/** 只读读取自动 memory 目录：不存在返回空；MEMORY.md 作为索引，其余 .md 按 mtime 倒序。 */
export async function readClaudeMemoryDir(dir: string): Promise<ClaudeMemoryView> {
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch {
    return { dir, files: [] }
  }
  let index: string | undefined
  const files: ClaudeMemoryFile[] = []
  for (const n of names.filter((x) => x.toLowerCase().endsWith('.md')).sort()) {
    const p = path.join(dir, n)
    try {
      const st = await fs.stat(p)
      if (!st.isFile()) continue
      const raw = await fs.readFile(p, 'utf8')
      if (n === 'MEMORY.md') index = raw
      else files.push({ ...parseMemoryFile(n, raw), mtime: st.mtimeMs })
    } catch {
      /* 单个文件读取失败：跳过 */
    }
  }
  files.sort((a, b) => b.mtime - a.mtime)
  return { dir, ...(index !== undefined ? { index } : {}), files }
}
