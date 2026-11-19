import { useState, type ClipboardEvent, type DragEvent, type RefObject } from 'react'
import { ingestFiles } from './attachmentPaste'
import { insertAtCaret, removePlaceholder, syncAttachments } from './composerLogic'
import { bodyWithAttachments, EMPTY_DETAIL_IMAGES, issueNumber } from './detailAttachments'
import { errMsg } from './newProjectLogic'
import { useStore } from './store'
import type { DraftImage } from './mainDraft'

function revokeUrl(url: string): void {
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
}

/**
 * 讨论回复框 / 任务留言框的粘贴 / 拖放图片（TK-168，复用主入口的附件实现）：
 * 截图存进项目附件目录，文本里插 `[Image #n]`，缩略图条由 {@link AttachmentStrip} 显示；
 * 提交时用 {@link build} 把路径以 Markdown 附在正文末尾，成功后调用 {@link done} 清理。
 * `key` 与草稿键相同（讨论 id / `comment:<任务>`）；图片随草稿保留在 store 里，切换面板后回来还在。
 */
export function useDetailAttachments(key: string, text: string, setText: (t: string) => void, taRef: RefObject<HTMLTextAreaElement | null>) {
  const state = useStore((s) => s.detailImages[key]) ?? EMPTY_DETAIL_IMAGES
  const patch = useStore((s) => s.patchDetailImages)
  const clear = useStore((s) => s.clearDetailImages)
  const [error, setError] = useState<string | null>(null)
  const images = state.images

  const insert = (insertText: string): void => {
    const ta = taRef.current
    const cur = useStore.getState().drafts[key] ?? text
    const r = insertAtCaret(cur, ta?.selectionStart ?? cur.length, ta?.selectionEnd ?? cur.length, insertText)
    setText(r.text)
    requestAnimationFrame(() => {
      taRef.current?.focus()
      taRef.current?.setSelectionRange(r.caret, r.caret)
    })
  }

  const take = async (files: File[]): Promise<void> => {
    setError(null)
    const r = await ingestFiles(files, {
      pathForFile: (f) => window.flagship.pathForFile(f),
      saveAttachment: (bytes, mime) => window.flagship.saveAttachment(bytes, mime),
      createUrl: (f) => URL.createObjectURL(f),
      nextNumber: () => {
        let n = 0
        patch(key, (cur) => {
          const issued = issueNumber(cur)
          n = issued.n
          return issued.next
        })
        return n
      }
    })
    if (r.saved.length > 0) patch(key, (cur) => ({ ...cur, images: [...cur.images, ...r.saved] }))
    if (r.parts.length > 0) insert(r.parts.join(' '))
    if (r.errors.length > 0) setError(r.errors.join('；'))
    else if (r.notImage) setError('剪贴板里的内容不是图片或文件')
  }

  return {
    images,
    error,
    /** 展开到 textarea 上 */
    handlers: {
      onPaste(e: ClipboardEvent<HTMLTextAreaElement>): void {
        const files = Array.from(e.clipboardData.files)
        if (files.length === 0) return // 纯文本：走默认粘贴
        e.preventDefault()
        void take(files).catch((err: unknown) => setError(errMsg(err)))
      },
      onDragOver(e: DragEvent<HTMLTextAreaElement>): void {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault()
      },
      onDrop(e: DragEvent<HTMLTextAreaElement>): void {
        const files = Array.from(e.dataTransfer.files)
        if (files.length === 0) return
        e.preventDefault()
        void take(files).catch((err: unknown) => setError(errMsg(err)))
      }
    },
    /** 缩略图条点 ✕：删图片，同时删掉文本里的占位符 */
    remove(n: number): void {
      const img = images.find((i) => i.n === n)
      if (img) revokeUrl(img.url)
      patch(key, (cur) => ({ ...cur, images: cur.images.filter((i) => i.n !== n) }))
      setText(removePlaceholder(useStore.getState().drafts[key] ?? text, n))
    },
    /** 文本变化：手动删掉占位符的图片同步移除 */
    onTextChange(next: string): void {
      const kept = syncAttachments(next, images)
      if (kept !== images) {
        for (const i of images) if (!kept.includes(i)) revokeUrl(i.url)
        patch(key, (cur) => ({ ...cur, images: [...kept] as DraftImage[] }))
      }
      setText(next)
    },
    /** 提交用的正文（含附件路径 Markdown） */
    build: (): string => bodyWithAttachments(text, images).body,
    /** 提交成功：回收缩略图地址并清掉图片 */
    done(): void {
      for (const i of images) revokeUrl(i.url)
      clear(key)
    },
    hasImages: images.length > 0
  }
}
