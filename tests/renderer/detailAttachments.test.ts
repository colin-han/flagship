import { describe, expect, it } from 'vitest'
import { attachmentMarkdown, fileImagePath } from '../../src/shared/attachments'
import { ingestFiles, type IngestDeps } from '../../src/renderer/attachmentPaste'
import { bodyWithAttachments, EMPTY_DETAIL_IMAGES, issueNumber } from '../../src/renderer/detailAttachments'
import { removePlaceholder, syncAttachments } from '../../src/renderer/composerLogic'
import type { DraftImage } from '../../src/renderer/mainDraft'

const img = (n: number, path = `/p/attachments/${n}.png`): DraftImage => ({ n, path, mime: 'image/png', url: `blob:${n}` })
const file = (type: string, size = 10, bytes = 4): File => ({ type, size, arrayBuffer: async () => new ArrayBuffer(bytes) }) as unknown as File

function deps(over: Partial<IngestDeps> = {}): IngestDeps & { issued: number } {
  const d: IngestDeps & { issued: number } = {
    issued: 0,
    pathForFile: () => '',
    saveAttachment: async (_b: Uint8Array, mime: string) => ({ path: `/p/attachments/x.${mime.split('/')[1]}`, mime }),
    createUrl: () => 'blob:x',
    nextNumber: () => ++d.issued,
    ...over
  }
  return d
}

describe('ingestFiles：粘贴 / 拖放图片的公共逻辑', () => {
  it('截图依次编号并产生占位符', async () => {
    const d = deps()
    const r = await ingestFiles([file('image/png'), file('image/jpeg')], d)
    expect(r.saved.map((i) => i.n)).toEqual([1, 2])
    expect(r.parts).toEqual(['[Image #1]', '[Image #2]'])
    expect(r.errors).toEqual([])
    expect(r.notImage).toBe(false)
  })
  it('编号接着已发出的最大编号，删掉后不复用', async () => {
    const d = deps()
    d.issued = 2 // 已发出 #1 #2，其中 #1 被删
    const r = await ingestFiles([file('image/png')], d)
    expect(r.saved[0]?.n).toBe(3)
  })
  it('Finder 文件走路径；不支持的类型 / 超大 / 非图片给出原因', async () => {
    const r1 = await ingestFiles([file('image/png')], deps({ pathForFile: () => '/Users/a/b.png' }))
    expect(r1.saved).toEqual([])
    expect(r1.parts[0]).toContain('/Users/a/b.png')
    const r2 = await ingestFiles([file('image/bmp')], deps())
    expect(r2.errors[0]).toContain('不支持的图片类型')
    const r3 = await ingestFiles([file('text/plain')], deps())
    expect(r3.notImage).toBe(true)
  })
  it('存盘失败记录错误，其余图片照常保存', async () => {
    let calls = 0
    const r = await ingestFiles([file('image/png'), file('image/png')], deps({ saveAttachment: async (_b, mime) => (++calls === 1 ? Promise.reject(new Error('磁盘满')) : { path: '/p/a.png', mime }) }))
    expect(r.errors).toEqual(['磁盘满'])
    expect(r.saved).toHaveLength(1)
  })
})

describe('编号与删除', () => {
  it('issueNumber 只增不减', () => {
    const a = issueNumber(EMPTY_DETAIL_IMAGES)
    const b = issueNumber(a.next)
    expect([a.n, b.n]).toEqual([1, 2])
  })
  it('删除占位符后同步移除图片，新图继续往后编号', () => {
    const images = [img(1), img(2)]
    const text = removePlaceholder('看 [Image #1] 和 [Image #2]', 1)
    expect(syncAttachments(text, images).map((i) => i.n)).toEqual([2])
    expect(issueNumber({ images: [img(2)], issued: 2 }).n).toBe(3)
  })
})

describe('bodyWithAttachments：正文附上图片路径', () => {
  it('带图片：路径以 Markdown 附在末尾', () => {
    const { body, attachments } = bodyWithAttachments('见截图 [Image #1]  ', [img(1, '/p/attachments/a.png')])
    expect(body).toBe('见截图 [Image #1]\n\n附件：\n![Image #1](file:///p/attachments/a.png)')
    expect(attachments).toHaveLength(1)
  })
  it('手动删掉占位符的图片不发送', () => {
    const { body } = bodyWithAttachments('只有文字', [img(1)])
    expect(body).toBe('只有文字')
  })
  it('没有图片时正文原样', () => {
    expect(bodyWithAttachments('hello', []).body).toBe('hello')
  })
  it('路径含空格用 <> 包住；fileImagePath 还原', () => {
    const md = attachmentMarkdown([{ n: 2, path: '/My Docs/a (1).png', mime: 'image/png' }])
    expect(md).toContain('![Image #2](<file:///My Docs/a (1).png>)')
    expect(fileImagePath('file:///p/a.png')).toBe('/p/a.png')
    expect(fileImagePath('https://x/y.png')).toBeUndefined()
    expect(fileImagePath(undefined)).toBeUndefined()
  })
})
