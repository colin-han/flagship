import { imagePlaceholder, validateAttachment } from '@shared/attachments'
import { formatPaths } from './composerLogic'
import { errMsg } from './newProjectLogic'
import type { DraftImage } from './mainDraft'

/** 粘贴 / 拖放文件所需的外部能力（IPC、blob URL、编号分配），注入后便于测试。 */
export interface IngestDeps {
  pathForFile(f: File): string
  saveAttachment(bytes: Uint8Array, mime: string): Promise<{ path: string; mime: string }>
  createUrl(f: File): string
  /** 分配下一个图片编号（只增不减，由调用方记录已发出的最大编号）。 */
  nextNumber(): number
}

export interface IngestResult {
  /** 要插入输入框的文本片段：Finder 文件的路径、图片的 `[Image #n]` 占位符 */
  parts: string[]
  /** 新存好的图片（待追加到草稿图片列表） */
  saved: DraftImage[]
  errors: string[]
  /** 有文件但既没得到路径也没得到图片：剪贴板里不是图片或文件 */
  notImage: boolean
}

/**
 * 粘贴 / 拖放文件的公共逻辑（主入口、讨论回复框、任务留言框共用）：
 * 从 Finder 复制的文件把绝对路径放进文本；剪贴板里的截图经 saveAttachment 存进项目附件目录，文本里放 `[Image #n]` 占位符。
 */
export async function ingestFiles(files: readonly File[], deps: IngestDeps): Promise<IngestResult> {
  const paths = files.map((f) => deps.pathForFile(f)).filter((p) => p !== '')
  const blobs = files.filter((f) => deps.pathForFile(f) === '' && f.type.startsWith('image/'))
  const parts: string[] = []
  if (paths.length > 0) parts.push(formatPaths(paths))
  const saved: DraftImage[] = []
  const errors: string[] = []
  for (const f of blobs) {
    const problem = validateAttachment(f.type, f.size)
    if (problem) {
      errors.push(problem)
      continue
    }
    try {
      const { path, mime } = await deps.saveAttachment(new Uint8Array(await f.arrayBuffer()), f.type)
      const n = deps.nextNumber()
      saved.push({ n, path, mime, url: deps.createUrl(f) })
      parts.push(imagePlaceholder(n))
    } catch (e) {
      errors.push(errMsg(e))
    }
  }
  return { parts, saved, errors, notImage: files.length > 0 && parts.length === 0 && errors.length === 0 }
}
