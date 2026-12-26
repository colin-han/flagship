import { memo } from 'react'
import { Brush, Container, Database, File, FileArchive, FileCode, FileCog, FileImage, FileJson, FileKey, FileLock, FileTerminal, FileText, Folder, FolderOpen, GitBranch, Globe, type LucideIcon } from 'lucide-react'
import type { FileIconKind } from '../fileIconLogic'

/** 种类 → 图标。加类型时在 fileIconLogic.ts 的表里加种类，再在这里给一个图标。 */
const ICONS: Readonly<Record<FileIconKind, LucideIcon>> = {
  folder: Folder,
  'folder-open': FolderOpen,
  code: FileCode,
  script: FileTerminal,
  json: FileJson,
  config: FileCog,
  markdown: FileText,
  html: Globe,
  style: Brush,
  image: FileImage,
  data: Database,
  archive: FileArchive,
  lock: FileLock,
  secret: FileKey,
  git: GitBranch,
  container: Container,
  file: File
}

/**
 * 文件树行前的类型图标（TK-571）：装饰用，对读屏隐藏；颜色按种类走 CSS（.file-tree-icon.kind-*）。
 * data-kind 供 e2e 断言用。
 */
// memo：树的状态（选中、悬停、展开）变化时，只有 kind 变了的行才重新生成 SVG（上万行时每行一个 SVG 开销明显）。
export const FileTypeIcon = memo(function FileTypeIcon({ kind }: { kind: FileIconKind }): React.JSX.Element {
  const Icon = ICONS[kind]
  return (
    <span className={`file-tree-icon kind-${kind}`} data-kind={kind} aria-hidden="true">
      <Icon size={14} strokeWidth={1.6} aria-hidden="true" />
    </span>
  )
})
