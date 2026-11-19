import { attachmentMarkdown } from '@shared/attachments'
import { syncAttachments } from './composerLogic'
import type { DraftImage } from './mainDraft'

/** 讨论回复框 / 任务留言框的待发送图片（TK-168）：图片列表与本条消息已发出的最大编号。 */
export interface DetailImages {
  images: DraftImage[]
  /** 本条消息内已发出的最大图片编号（只增不减，删掉 #1 后新图是 #3） */
  issued: number
}

export const EMPTY_DETAIL_IMAGES: DetailImages = { images: [], issued: 0 }

/** 分配下一个编号并登记：返回新状态与编号。 */
export function issueNumber(cur: DetailImages): { next: DetailImages; n: number } {
  const n = cur.issued + 1
  return { next: { ...cur, issued: n }, n }
}

/**
 * 提交时的正文：文本里仍有占位符的图片，把路径以 Markdown 附在正文末尾（`![Image #1](file:///…)`）；
 * 没有图片时正文原样（去首尾空白）。手动删掉占位符的图片不发送。
 */
export function bodyWithAttachments(text: string, images: readonly DraftImage[]): { body: string; attachments: DraftImage[] } {
  const attachments = [...syncAttachments(text, images)]
  return { body: text.trim() + attachmentMarkdown(attachments.map(({ n, path, mime }) => ({ n, path, mime }))), attachments }
}
