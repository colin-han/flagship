import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BoardStore } from '../../src/main/store/boardStore'

/** 造一份 D-151 之前的旧数据：text 主题（topic/index.txt），可带绑定路径与未入库的草稿标记。现在的代码写不出这种数据。 */
export async function seedTextTopic(board: BoardStore, id: string, content: string, bound?: { repoPath: string; draft?: boolean }): Promise<void> {
  await mkdir(board.topicDir(id), { recursive: true })
  await writeFile(join(board.topicDir(id), 'index.txt'), content)
  await board.patchDiscussion(id, (doc) => {
    doc.topicFormat = 'text'
    doc.body = `【文本主题】文本文件主题\n\n${doc.body.slice(doc.body.indexOf('## 讨论记录'))}`
    if (!bound) return
    doc.repoPath = bound.repoPath
    if (bound.draft) doc.repoDraft = true
  })
}
