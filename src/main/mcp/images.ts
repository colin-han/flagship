import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { AGENT_IMAGE_EXTS, imageMarkdown, MAX_ATTACHMENTS_PER_MESSAGE, validateAgentImage } from '../../shared/attachments'

/**
 * agent 经 MCP `images` 附图（TK-225）：校验后把本机文件复制进项目附件目录，返回追加在正文末尾的 markdown。
 * 任一张失败整体报错（不留半截复制结果的引用）；没有 images 原样返回正文。
 */
export async function attachImages(body: string, images: readonly string[] | undefined, attachmentsDir: string | undefined): Promise<string> {
  if (!images || images.length === 0) return body
  if (!attachmentsDir) throw new Error('当前环境不支持附图')
  if (images.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new Error(`一次最多附 ${MAX_ATTACHMENTS_PER_MESSAGE} 张图片`)
  // 先全部校验，再复制
  const checked: Array<{ path: string; ext: string }> = []
  for (const p of images) {
    let size: number
    try {
      const s = await stat(p)
      if (!s.isFile()) throw new Error(`不是文件：${p}`)
      size = s.size
    } catch (e) {
      throw new Error(e instanceof Error && e.message.startsWith('不是文件') ? e.message : `图片不存在或无法读取：${p}`, { cause: e })
    }
    const problem = validateAgentImage(p, size)
    if (problem) throw new Error(problem)
    const ext = (/\.([A-Za-z0-9]+)$/.exec(p)?.[1] ?? 'png').toLowerCase()
    checked.push({ path: p, ext: ext === 'jpeg' ? 'jpg' : AGENT_IMAGE_EXTS.includes(ext) ? ext : 'png' })
  }
  await mkdir(attachmentsDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
  const names: string[] = []
  for (const c of checked) {
    const name = `${stamp}-${randomBytes(3).toString('hex')}.${c.ext}`
    await copyFile(c.path, join(attachmentsDir, name))
    names.push(name)
  }
  const head = body.trimEnd()
  return `${head}${head === '' ? '' : '\n\n'}${imageMarkdown(names)}`
}
