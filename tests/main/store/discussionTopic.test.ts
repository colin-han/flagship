import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { artifactUrl, encodeDocId, resolveArtifactUrl, serveArtifact } from '../../../src/main/artifacts/protocol'
import { BoardStore } from '../../../src/main/store/boardStore'
import { parseDiscussionBody, splitDiscussionBody } from '@flagship/board-core'
import { EventLog } from '../../../src/main/store/eventLog'
import { loadTopicFiles, normalizeTopicPath, TOPIC_FILE_MAX_BYTES, TOPIC_MAX_FILES, topicSummary } from '../../../src/main/store/discussionTopic'

let dir: string
let board: BoardStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'topic-'))
  board = new BoardStore(dir, new EventLog(dir))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const html = (title: string, text: string): string => `<!doctype html><html><head><title>${title}</title><style>p{}</style></head><body><h1>${title}</h1><p>${text}</p><script>alert(1)</script></body></html>`
const mkD = (): Promise<{ id: string }> => board.createDiscussion({ title: '议题', body: '原主题', needsUser: false, createdBy: 'architect' })
const exists = async (p: string): Promise<boolean> => (await stat(p).catch(() => undefined)) !== undefined

describe('路径校验（D-73）', () => {
  it('接受普通相对路径', () => {
    expect(normalizeTopicPath('index.html')).toBe('index.html')
    expect(normalizeTopicPath(' img/a.png ')).toBe('img/a.png')
  })

  it.each([
    ['', '不能为空'],
    ['/etc/passwd', '绝对路径'],
    ['C:/x/index.html', '绝对路径'],
    ['../x.html', '..'],
    ['a/../../x.html', '..'],
    ['a/./b.html', '空片段或 .'],
    ['a//b.html', '空片段或 .'],
    ['.env', '隐藏文件'],
    ['img/.hidden/a.png', '隐藏文件'],
    ['a\\b.html', '反斜杠'],
    ['a\0b', '不合法']
  ])('拒绝 %j', (path, reason) => {
    expect(() => normalizeTopicPath(path)).toThrow(reason)
  })

  it('files：必须含 index.html；路径重复、content 与 fromPath 二选一、文件数与大小限制', async () => {
    await expect(loadTopicFiles([])).rejects.toThrow('index.html')
    await expect(loadTopicFiles([{ path: 'a.css', content: 'x' }])).rejects.toThrow('index.html')
    await expect(loadTopicFiles([{ path: 'index.html', content: 'x' }, { path: 'index.slide.html', content: 'y' }])).rejects.toThrow('不能同时存在')
    expect((await loadTopicFiles([{ path: 'index.slide.html', content: '<h1>s</h1>' }])).map((f) => f.path)).toEqual(['index.slide.html'])
    await expect(loadTopicFiles([{ path: 'index.html', content: 'x' }, { path: 'INDEX.html', content: 'y' }])).rejects.toThrow('重复')
    await expect(loadTopicFiles([{ path: 'index.html' }])).rejects.toThrow('二选一')
    await expect(loadTopicFiles([{ path: 'index.html', content: 'x', fromPath: '/a.png' }])).rejects.toThrow('二选一')
    await expect(loadTopicFiles([{ path: 'index.html', content: 'x'.repeat(TOPIC_FILE_MAX_BYTES + 1) }])).rejects.toThrow('单文件上限')
    const many = Array.from({ length: TOPIC_MAX_FILES + 1 }, (_, i) => ({ path: i === 0 ? 'index.html' : `f${i}.txt`, content: 'x' }))
    await expect(loadTopicFiles(many)).rejects.toThrow('数量')
    // 总大小：4 个 9MB 文件 > 30MB
    const big = 'x'.repeat(9 * 1024 * 1024)
    await expect(loadTopicFiles([{ path: 'index.html', content: big }, { path: 'a.txt', content: big }, { path: 'b.txt', content: big }, { path: 'c.txt', content: big }])).rejects.toThrow('总大小')
  })

  it('fromPath：只接受本机绝对路径的图片文件', async () => {
    const img = join(dir, 'a.png')
    await writeFile(img, Buffer.from([1, 2, 3]))
    const ok = await loadTopicFiles([{ path: 'index.html', content: '<img src="a.png">' }, { path: 'a.png', fromPath: img }])
    expect(ok.find((f) => f.path === 'a.png')?.data).toEqual(Buffer.from([1, 2, 3]))
    await expect(loadTopicFiles([{ path: 'index.html', content: 'x' }, { path: 'a.png', fromPath: 'a.png' }])).rejects.toThrow('绝对路径')
    const txt = join(dir, 'secret.txt')
    await writeFile(txt, 'secret')
    await expect(loadTopicFiles([{ path: 'index.html', content: 'x' }, { path: 'a.png', fromPath: txt }])).rejects.toThrow('只接受图片')
    await expect(loadTopicFiles([{ path: 'index.html', content: 'x' }, { path: 'a.png', fromPath: join(dir, 'missing.png') }])).rejects.toThrow('不是可读的文件')
  })
})

describe('摘要', () => {
  it('title + 去掉标签 / script / style 后的纯文本，单行，最多 500 字', () => {
    const s = topicSummary(html('方案 A', '这是&nbsp;正文 &amp; 说明'))
    expect(s).toBe('【html 主题】方案 A\n\n方案 A 这是 正文 & 说明')
    expect(s).not.toContain('alert')
    expect(s).not.toContain('p{}')
    const long = topicSummary(html('t', '字'.repeat(800)))
    expect(Array.from(long.split('\n\n')[1] ?? '').length).toBeLessThanOrEqual(502)
    expect(long.endsWith('…')).toBe(true)
  })

  it('摘要不会在行首产生 markdown 标题（不干扰 ## 讨论记录 的切分）', () => {
    expect(topicSummary('<title>## 讨论记录</title>').startsWith('【html 主题】')).toBe(true)
  })
})

describe('html 主题读写与版本（D-73）', () => {
  it('md → html：topic 目录落盘、frontmatter 记 topicFormat、正文主题位置是摘要、追加留言、旧 md 存历史', async () => {
    await mkD()
    const d = await board.updateTopic('D-1', 'worker-1', { format: 'html', files: [{ path: 'index.html', content: html('方案', '内容一') }, { path: 'css/a.css', content: 'body{}' }] }, '改成 html')
    expect(d.topicFormat).toBe('html')
    expect(d.questionVersion).toBe(2)
    expect(await readFile(join(board.topicDir('D-1'), 'index.html'), 'utf8')).toContain('内容一')
    expect(await readFile(join(board.topicDir('D-1'), 'css', 'a.css'), 'utf8')).toBe('body{}')
    const got = await board.getDiscussion('D-1')
    expect(got.topicFormat).toBe('html')
    expect(got.body.startsWith('【html 主题】方案')).toBe(true)
    expect(got.body).toContain('· worker-1\n\n已更新主题（v2）：改成 html')
    const raw = await readFile(join(dir, 'discussions', (await readdir(join(dir, 'discussions'))).find((n) => n.endsWith('.md')) as string), 'utf8')
    expect(raw).toContain('topicFormat: html')
    const h = await board.questionHistory('D-1')
    expect(h).toHaveLength(1)
    expect(h[0]).toMatchObject({ version: 1, question: '原主题' })
    expect(h[0]?.format).toBeUndefined()
  })

  it('html → html：整个 topic 目录存进历史版本；新目录整体替换（旧文件消失）', async () => {
    await mkD()
    await board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'index.html', content: html('v2', 'two') }, { path: 'old.css', content: 'x' }] }, 'r2')
    await board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'index.html', content: html('v3', 'three') }] }, 'r3')
    expect(await exists(join(board.topicDir('D-1'), 'old.css'))).toBe(false)
    expect(await readFile(join(board.topicDir('D-1'), 'index.html'), 'utf8')).toContain('three')
    const v2 = await board.topicVersionDir('D-1', 2)
    expect(v2).toBeDefined()
    expect(await readFile(join(v2 as string, 'index.html'), 'utf8')).toContain('two')
    expect(await readFile(join(v2 as string, 'old.css'), 'utf8')).toBe('x')
    expect(await board.topicVersionDir('D-1', 1)).toBeUndefined() // v1 是 md，没有 topic 副本
    const h = await board.questionHistory('D-1')
    expect(h.map((v) => [v.version, v.format ?? 'md'])).toEqual([
      [1, 'md'],
      [2, 'html']
    ])
    expect((await board.getDiscussion('D-1')).questionVersion).toBe(3)
  })

  it('html → md：旧 topic 存进历史，当前 topic 目录与 topicFormat 清除，主题是新 md', async () => {
    await mkD()
    await board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'index.html', content: html('h', 'body') }] }, '转 html')
    const d = await board.updateTopic('D-1', 'w', { format: 'md', content: '又改回 md' }, '转回 md')
    expect(d.topicFormat).toBeUndefined()
    expect(await exists(board.topicDir('D-1'))).toBe(false)
    expect((await board.getDiscussion('D-1')).body.startsWith('又改回 md')).toBe(true)
    expect(await exists(join((await board.topicVersionDir('D-1', 2)) as string, 'index.html'))).toBe(true)
    expect((await board.questionHistory('D-1')).map((v) => v.format ?? 'md')).toEqual(['md', 'html'])
  })

  it('校验失败时讨论一字不改：路径越界 / 缺 index.html / reason 为空', async () => {
    await mkD()
    const before = (await board.getDiscussion('D-1')).body
    await expect(board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: '../evil.html', content: 'x' }, { path: 'index.html', content: 'y' }] }, 'r')).rejects.toThrow('..')
    await expect(board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'a.html', content: 'x' }] }, 'r')).rejects.toThrow('index.html')
    await expect(board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'index.html', content: 'x' }] }, '  ')).rejects.toThrow('reason')
    const now = await board.getDiscussion('D-1')
    expect(now.body).toBe(before)
    expect(now.topicFormat).toBeUndefined()
    expect(await exists(board.topicDir('D-1'))).toBe(false)
    expect(await board.questionHistory('D-1')).toEqual([])
    expect((await readdir(join(dir, 'discussions'))).filter((n) => n.includes('.new-'))).toEqual([])
  })

  it('已定论的讨论也能更新 html 主题；html 主题讨论不会被当成多个讨论', async () => {
    await mkD()
    await board.setDiscussionStatus('D-1', 'architect', 'settled')
    const d = await board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'index.html', content: html('结论', '最终') }] }, '写最终结论')
    expect(d.status).toBe('settled')
    expect((await board.listDiscussions()).map((x) => x.id)).toEqual(['D-1'])
  })
})

describe('text 主题读写与版本（D-7 / TK-36）', () => {
  const textOf = async (dir: string): Promise<string> => readFile(join(dir, 'index.txt'), 'utf8')
  const current = (): Promise<string | undefined> => board.textTopic('D-1')

  it('md → text：原文一字不改地存进 topic/index.txt，正文主题位置是自动摘要，frontmatter 记 topicFormat: text，追加留言', async () => {
    await mkD()
    // 首尾空白、CRLF、没有末尾换行、单独一行的「讨论记录」标题、未闭合的代码块——md 主题放不下的内容
    const raw = '\n\n  ## 讨论记录\n```ts\nconst a = 1\r\n`\r\n\t'
    const d = await board.updateTopic('D-1', 'architect', { format: 'text', content: raw }, '绑定文本文件')
    expect(d.topicFormat).toBe('text')
    expect(d.questionVersion).toBe(2)
    expect(await textOf(board.topicDir('D-1'))).toBe(raw)
    expect(await current()).toBe(raw)
    expect(d.body.startsWith('【文本主题】文本文件主题 · 7 行\n\n## 讨论记录')).toBe(true)
    expect(d.body).toContain('· architect\n\n已更新主题（v2）：绑定文本文件')
    // 讨论正文仍然能正常切成主题与讨论记录（原文里的「## 讨论记录」没有进正文）
    expect(parseDiscussionBody(d.body)?.question).toBe('【文本主题】文本文件主题 · 7 行')
    expect(parseDiscussionBody(d.body)?.entries).toHaveLength(1)
    expect(splitDiscussionBody(d.body)?.log.startsWith('## 讨论记录')).toBe(true)
    const rawDoc = await readFile(join(dir, 'discussions', (await readdir(join(dir, 'discussions'))).find((n) => n.endsWith('.md')) as string), 'utf8')
    expect(rawDoc).toContain('topicFormat: text')
    const h = await board.questionHistory('D-1')
    expect(h).toEqual([{ version: 1, editedAt: expect.any(String), editedBy: 'architect', reason: '绑定文本文件', question: '原主题' }])
    const got = await board.getDiscussion('D-1')
    expect((await board.listDiscussions()).map((x) => x.id)).toEqual(['D-1']) // topic 目录不会被当成别的讨论
    expect(got.topicFormat).toBe('text')
  })

  it('text → text：旧原文的整个 topic 目录存进历史版本；textTopic 能读当前版本与指定历史版本；questionHistory 标出 text', async () => {
    await mkD()
    await board.updateTopic('D-1', 'w', { format: 'text', content: '第一版\n' }, 'v2')
    await board.updateTopic('D-1', 'w', { format: 'text', content: '第二版' }, 'v3')
    expect(await current()).toBe('第二版')
    expect(await board.textTopic('D-1', 3)).toBe('第二版')
    const v2 = await board.topicVersionDir('D-1', 2)
    expect(v2).toBeDefined()
    expect(await textOf(v2 as string)).toBe('第一版\n')
    expect(await board.textTopic('D-1', 2)).toBe('第一版\n')
    expect(await board.textTopic('D-1', 1)).toBeUndefined() // v1 是 md
    expect(await board.textTopic('D-1', 9)).toBeUndefined()
    const h = await board.questionHistory('D-1')
    expect(h.map((v) => [v.version, v.format ?? 'md'])).toEqual([
      [1, 'md'],
      [2, 'text']
    ])
    expect(h[1]?.question).toBe('【文本主题】文本文件主题 · 1 行')
    // 当前主题：目录与原文
    expect(await board.currentTopic('D-1')).toEqual({ format: 'text', dir: board.topicDir('D-1'), content: '第二版' })
    // 不是 html：预览信息（当前版本与历史版本）都不给
    expect(await board.topicInfo('D-1')).toBeUndefined()
    expect(await board.topicInfo('D-1', 2)).toBeUndefined()
  })

  it('空内容可以（空文件）；md / text / html 三种格式可以互相切换，切走时 topic 目录按格式处理', async () => {
    await mkD()
    const e = await board.updateTopic('D-1', 'w', { format: 'text', content: '' }, '空文件')
    expect(e.body.startsWith('【文本主题】文本文件主题 · 0 行（空文件）')).toBe(true)
    expect(await current()).toBe('')
    await board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'index.html', content: html('t', 'x') }] }, '转 html')
    expect((await board.getDiscussion('D-1')).topicFormat).toBe('html')
    expect(await exists(join(board.topicDir('D-1'), 'index.txt'))).toBe(false)
    await board.updateTopic('D-1', 'w', { format: 'text', content: '又回 text' }, '转回 text')
    expect(await exists(join(board.topicDir('D-1'), 'index.html'))).toBe(false)
    expect(await current()).toBe('又回 text')
    const d = await board.updateTopic('D-1', 'w', { format: 'md', content: '最后是 md' }, '转 md')
    expect(d.topicFormat).toBeUndefined()
    expect(await exists(board.topicDir('D-1'))).toBe(false)
    expect(await current()).toBeUndefined()
    // 被替换的 text 版本（v4）在历史里读得到
    expect(await board.textTopic('D-1', 4)).toBe('又回 text')
    expect((await board.questionHistory('D-1')).map((v) => v.format ?? 'md')).toEqual(['md', 'text', 'html', 'text'])
  })

  it('校验失败时讨论一字不改：超过 1MB、含不可见字符、落单的代理项、与当前内容相同', async () => {
    await mkD()
    await board.updateTopic('D-1', 'w', { format: 'text', content: '原文' }, 'v2')
    const before = (await board.getDiscussion('D-1')).body
    await expect(board.updateTopic('D-1', 'w', { format: 'text', content: 'a'.repeat(1024 * 1024 + 1) }, '太大')).rejects.toThrow('超过上限 1 MB')
    await expect(board.updateTopic('D-1', 'w', { format: 'text', content: 'a\0b' }, '有 NUL')).rejects.toThrow('不可见字符')
    await expect(board.updateTopic('D-1', 'w', { format: 'text', content: 'a\u001fb' }, '有控制字符')).rejects.toThrow('不可见字符')
    await expect(board.updateTopic('D-1', 'w', { format: 'text', content: 'a\ud800b' }, '代理项')).rejects.toThrow('无法按 UTF-8 保存')
    await expect(board.updateTopic('D-1', 'w', { format: 'text', content: '原文' }, '没改')).rejects.toThrow('没有修改')
    await expect(board.updateTopic('D-1', 'w', { format: 'text', content: 'x' }, '  ')).rejects.toThrow('reason')
    const now = await board.getDiscussion('D-1')
    expect(now.body).toBe(before)
    expect(now.questionVersion).toBe(2)
    expect(await current()).toBe('原文')
    expect(await board.questionHistory('D-1')).toHaveLength(1)
  })

  it('上限刚好 1MB 的文本可以保存；BOM 与中文原样保留', async () => {
    await mkD()
    const bom = '\ufeff# 标题\n中文 😀'
    await board.updateTopic('D-1', 'w', { format: 'text', content: bom }, '带 BOM')
    expect(await current()).toBe(bom)
    const limit = 'a'.repeat(1024 * 1024)
    await board.updateTopic('D-1', 'w', { format: 'text', content: limit }, '刚好 1MB')
    expect((await current())?.length).toBe(1024 * 1024)
  })
})

describe('预览地址（D-73）：复用 flagship-artifact 协议，docId = discussion:D-n[@v<k>]', () => {
  // 与 SessionIoService.discussionTopicBaseDir 同样的解析
  const lookup = async (slug: string, docId: string): Promise<string | undefined> => {
    const m = /^discussion:(D-\d+)(?:@v(\d+))?$/.exec(docId)
    if (slug !== 'demo' || !m) return undefined
    return m[2] === undefined ? board.topicDir(m[1] as string) : board.topicVersionDir(m[1] as string, Number(m[2]))
  }

  it('当前版本与历史版本的 index.html / 资源都能读到；越界与未知版本被拒绝', async () => {
    await mkD()
    await board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'index.html', content: html('v2', 'two') }, { path: 'img/a.svg', content: '<svg/>' }] }, 'r2')
    await board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'index.html', content: html('v3', 'three') }] }, 'r3')
    const cur = await serveArtifact(artifactUrl('demo', 'discussion:D-1', 'index.html'), lookup)
    expect(cur.status).toBe(200)
    const curText = await cur.text()
    expect(curText).toContain('three')
    expect(curText).toContain('flagship-topic-height') // 流式主题注入高度上报脚本
    const old = await serveArtifact(artifactUrl('demo', 'discussion:D-1@v2', 'index.html'), lookup)
    expect(await old.text()).toContain('two')
    expect((await serveArtifact(artifactUrl('demo', 'discussion:D-1@v2', 'img/a.svg'), lookup)).status).toBe(200)
    expect(await resolveArtifactUrl(`flagship-artifact://demo/${encodeDocId('discussion:D-1')}/..%2F..%2Fx.md`, lookup)).toMatchObject({ status: 403 })
    expect((await serveArtifact(artifactUrl('demo', 'discussion:D-1@v1', 'index.html'), lookup)).status).toBe(404) // v1 是 md
    expect((await serveArtifact(artifactUrl('demo', 'discussion:D-9', 'index.html'), lookup)).status).toBe(404)
  })

  it('index.slide.html（固定 16:9）不注入高度脚本；主题信息带布局与主文件', async () => {
    await mkD()
    await board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'index.slide.html', content: html('s', 'slide') }] }, '幻灯片')
    const res = await serveArtifact(artifactUrl('demo', 'discussion:D-1', 'index.slide.html'), lookup)
    expect(await res.text()).not.toContain('flagship-topic-height')
    expect(await board.topicInfo('D-1')).toMatchObject({ main: 'index.slide.html', layout: 'fixed-16:9', version: 2 })
    await board.updateTopic('D-1', 'w', { format: 'html', files: [{ path: 'index.html', content: html('f', 'flow') }] }, '改流式')
    expect(await board.topicInfo('D-1')).toMatchObject({ main: 'index.html', layout: 'flow', version: 3 })
    expect(await board.topicInfo('D-1', 2)).toMatchObject({ main: 'index.slide.html', layout: 'fixed-16:9', version: 2 })
    expect(await board.topicInfo('D-1', 1)).toBeUndefined() // v1 是 md
  })
})
