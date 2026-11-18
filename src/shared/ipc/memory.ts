/** 某角色的 memory：正文、版本（内容哈希）与最后修改者 / 时间。 */
export interface MemoryView {
  content: string
  version: string
  updatedBy?: string
  updatedAt?: string
}

/** Claude Code 自动 memory 的一条（只读）：frontmatter 的 name / description / metadata.type + 正文。 */
export interface ClaudeMemoryFile {
  file: string
  name: string
  description?: string
  type?: string
  body: string
  mtime: number
}

/** 会话所在仓库的 Claude Code 自动 memory（目录由 git 主仓库根决定，所有会话共用）；目录不存在时 files 为空。 */
export interface ClaudeMemoryView {
  dir: string
  index?: string
  files: ClaudeMemoryFile[]
}

/** 保存 memory：ok=false 表示 version 与当前内容不符（agent 刚改过），带回当前内容。 */
export type SaveMemoryResult = { ok: true; memory: MemoryView } | { ok: false; current: MemoryView }
