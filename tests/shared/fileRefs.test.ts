import { describe, expect, it } from 'vitest'
import { absPathRegex, boundDiscussionOf, extractFileCandidates, fileRefOf, invisibleCharsReason, isBindableFile, isImageFile, normalizeFileRef, parseFileRef, previewKindByExt, stripBom } from '../../src/shared/fileRefs'

const ROOT = '/repo/demo'

describe('normalizeFileRef', () => {
  it('相对路径、./ 前缀、行号写法', () => {
    expect(normalizeFileRef('docs/a.md')).toEqual({ path: 'docs/a.md' })
    expect(normalizeFileRef('./docs/a.md')).toEqual({ path: 'docs/a.md' })
    expect(normalizeFileRef('src/x.ts:42')).toEqual({ path: 'src/x.ts', line: 42 })
    expect(normalizeFileRef('src/x.ts:42:7')).toEqual({ path: 'src/x.ts', line: 42 })
    expect(normalizeFileRef('src/x.ts#L12')).toEqual({ path: 'src/x.ts', line: 12 })
    expect(normalizeFileRef('src/x.ts#L12-L20')).toEqual({ path: 'src/x.ts', line: 12 })
    expect(normalizeFileRef('README.md')).toEqual({ path: 'README.md' })
    expect(normalizeFileRef('Makefile')).toEqual({ path: 'Makefile' })
  })
  it('集成目录绝对路径转相对；其他绝对路径、越界、URL 一律拒绝', () => {
    expect(normalizeFileRef(`${ROOT}/docs/a.md:3`, ROOT)).toEqual({ path: 'docs/a.md', line: 3 })
    expect(normalizeFileRef(`${ROOT}/docs/a.md`, `${ROOT}/`)).toEqual({ path: 'docs/a.md' })
    expect(normalizeFileRef('/etc/passwd', ROOT)).toBeNull()
    expect(normalizeFileRef(`${ROOT}-other/a.md`, ROOT)).toBeNull()
    expect(normalizeFileRef('/repo/demo/docs/a.md')).toBeNull() // 不知道根目录时不接受绝对路径
    expect(normalizeFileRef('../secret.md')).toBeNull()
    expect(normalizeFileRef('docs/../../secret.md')).toBeNull()
    expect(normalizeFileRef(`${ROOT}/../etc/a.md`, ROOT)).toBeNull()
    expect(normalizeFileRef('https://example.com/a.md')).toBeNull()
    expect(normalizeFileRef('mailto:a@b.c')).toBeNull()
    expect(normalizeFileRef('#anchor')).toBeNull()
    expect(normalizeFileRef('~/x.md')).toBeNull()
  })
  it('命令 / 普通词 / 特殊字符 / 无扩展名不算路径', () => {
    for (const s of ['yarn lint', 'foo', 'a b.md', 'docs/', 'src/', 'a|b.md', 'x/$HOME.md', '', '  ', 'dir/noext', 'v1.', '.hidden/', 'src/x.ts:0']) expect(normalizeFileRef(s)).toBeNull()
  })
  it('URL 编码的路径会被解码', () => {
    expect(normalizeFileRef('docs/%E4%B8%AD.md')).toEqual({ path: 'docs/中.md' })
  })
})

describe('fileRef 编码', () => {
  it('fileRefOf / parseFileRef 互逆', () => {
    expect(fileRefOf('a/b.md')).toBe('file:a/b.md')
    expect(fileRefOf('a/b.ts', 9)).toBe('file:a/b.ts:9')
    expect(parseFileRef('file:a/b.ts:9')).toEqual({ path: 'a/b.ts', line: 9 })
    expect(parseFileRef('file:a/b.md')).toEqual({ path: 'a/b.md' })
    expect(parseFileRef('TK-1')).toBeNull()
    expect(parseFileRef('file:')).toBeNull()
  })
})

describe('extractFileCandidates', () => {
  it('行内代码、markdown 链接、绝对路径；去重；忽略非路径', () => {
    const md = ['看 `docs/a.md` 和 `src/x.ts:12`，还有 [说明](docs/a.md) 与 [外链](https://e.com/a.md)。', `绝对：${ROOT}/lib/y.ts:3`, '命令 `yarn lint`，词 `foo`'].join('\n')
    expect(extractFileCandidates(md, ROOT)).toEqual(['docs/a.md', 'src/x.ts', 'lib/y.ts'])
  })
  it('没有候选 / 不带根目录时不识别绝对路径；数量有上限', () => {
    expect(extractFileCandidates('纯文本', ROOT)).toEqual([])
    expect(extractFileCandidates(`${ROOT}/a.md`)).toEqual([])
    const many = Array.from({ length: 300 }, (_, i) => `\`f${i}.md\``).join(' ')
    expect(extractFileCandidates(many)).toHaveLength(200)
  })
  it('absPathRegex 带行号', () => {
    expect([...`x ${ROOT}/a/b.ts:5 y`.matchAll(absPathRegex(ROOT))].map((m) => m[0])).toEqual([`${ROOT}/a/b.ts:5`])
  })
})

describe('previewKindByExt / isBindableFile', () => {
  it('按扩展名分类', () => {
    expect(previewKindByExt('a.md')).toBe('md')
    expect(previewKindByExt('a.HTML')).toBe('html')
    expect(previewKindByExt('a.png')).toBe('image')
    expect(previewKindByExt('a.ts')).toBe('text')
    expect(previewKindByExt('Makefile')).toBe('text')
    // 图片新格式（D-7）；扩展名只看最后一段，不区分大小写
    expect(previewKindByExt('a.bmp')).toBe('image')
    expect(previewKindByExt('a.AVIF')).toBe('image')
    expect(previewKindByExt('x.png.ts')).toBe('text')
    expect(previewKindByExt('img.png/README')).toBe('text')
    expect(previewKindByExt('.gitignore')).toBe('text')
    expect(isImageFile('a.jpg')).toBe(true)
    expect(isImageFile('a.json')).toBe(false)
  })

  it('能绑定讨论的文件（D-74 / D-7）：md / html 与其余文本文件；图片不能', () => {
    expect(isBindableFile('a.md')).toBe(true)
    expect(isBindableFile('a.htm')).toBe(true)
    expect(isBindableFile('a.ts')).toBe(true)
    expect(isBindableFile('package.json')).toBe(true)
    expect(isBindableFile('Makefile')).toBe(true)
    for (const p of ['a.png', 'a.JPG', 'a.webp', 'a.svg', 'a.ico', 'a.bmp', 'a.avif']) expect(isBindableFile(p), p).toBe(false)
  })
})

describe('不可见字符检查（D-7）', () => {
  const bytes = (s: string): Uint8Array => new TextEncoder().encode(s)
  it('正常的 UTF-8 文本、中文、emoji、制表 / 换行 / 回车 / 换页都不算', () => {
    expect(invisibleCharsReason(bytes('const a = 1\n'))).toBeUndefined()
    expect(invisibleCharsReason(bytes('\t缩进\r\n下一行\f换页'))).toBeUndefined()
    expect(invisibleCharsReason(bytes('中文 😀 家庭 👨‍👩‍👧 零宽空格\u200b 连字 \u200d'))).toBeUndefined()
    expect(invisibleCharsReason(bytes(''))).toBeUndefined()
    // 文件开头的 BOM 不算
    expect(invisibleCharsReason(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('BOM 后面的内容')]))).toBeUndefined()
  })
  it('NUL、其余 C0 控制字符、DEL 与 C1 控制字符、非法 UTF-8 都算，并给出原因', () => {
    expect(invisibleCharsReason(bytes('a\0b'))).toBe('含 NUL 字符（二进制文件）')
    expect(invisibleCharsReason(bytes('a\u0001b'))).toBe('含控制字符（U+0001）')
    expect(invisibleCharsReason(bytes('a\u000bb'))).toBe('含控制字符（U+000B）') // 垂直制表符不在放行之列
    expect(invisibleCharsReason(bytes('a\u001fb'))).toBe('含控制字符（U+001F）')
    expect(invisibleCharsReason(bytes('a\u007fb'))).toBe('含控制字符（U+007F）')
    expect(invisibleCharsReason(bytes('a\u0085b'))).toBe('含控制字符（U+0085）')
    expect(invisibleCharsReason(bytes('a\u009fb'))).toBe('含控制字符（U+009F）')
    expect(invisibleCharsReason(new Uint8Array([0x61, 0xc3, 0x28]))).toBe('不是合法的 UTF-8 文本') // 截断的 多字节序列
    // UTF-16 LE（带 BOM）：ASCII 文本里有 NUL → 按 NUL 报；只有中文时没有 NUL → 按非法 UTF-8 报
    expect(invisibleCharsReason(new Uint8Array([0x61, 0xff, 0xfe, 0x41, 0x00]))).toBe('含 NUL 字符（二进制文件）')
    expect(invisibleCharsReason(new Uint8Array([0xff, 0xfe, 0x4e, 0x2d]))).toBe('不是合法的 UTF-8 文本')
    // 有 NUL 时即使前面还有别的控制字符，也按 NUL 报（更像二进制文件）
    expect(invisibleCharsReason(new Uint8Array([0x61, 0x01, 0x02, 0x00, 0x62]))).toBe('含 NUL 字符（二进制文件）')
    expect(invisibleCharsReason(new Uint8Array([0xc0, 0x80]))).toBe('不是合法的 UTF-8 文本') // 过长的 NUL
    expect(invisibleCharsReason(new Uint8Array([0xed, 0xa0, 0x80]))).toBe('不是合法的 UTF-8 文本') // 代理项
  })
  it('整个文件都检查：NUL 不在开头的 8KB 里也能发现', () => {
    const data = new TextEncoder().encode('a'.repeat(9000))
    expect(invisibleCharsReason(new Uint8Array([...data, 0x00, 0x61]))).toBe('含 NUL 字符（二进制文件）')
    expect(invisibleCharsReason(new Uint8Array([...data, 0xc3, 0x28]))).toBe('不是合法的 UTF-8 文本')
  })
  it('stripBom 只去掉开头的 BOM', () => {
    expect(stripBom('\ufeff# 标题')).toBe('# 标题')
    expect(stripBom('a\ufeffb')).toBe('a\ufeffb')
    expect(stripBom('')).toBe('')
  })
})

describe('boundDiscussionOf（TK-489：点击已绑定讨论的文件直接打开讨论）', () => {
  const ds = [
    { id: 'D-1', repoPath: 'docs/a.md' },
    { id: 'D-2' },
    { id: 'D-3', repoPath: '' },
  ]
  it('已绑定的文件引用 → 讨论 id；带行号也一样', () => {
    expect(boundDiscussionOf(fileRefOf('docs/a.md'), ds)).toBe('D-1')
    expect(boundDiscussionOf(fileRefOf('docs/a.md', 12), ds)).toBe('D-1')
  })
  it('未绑定的文件引用 → undefined（保持文件预览）', () => {
    expect(boundDiscussionOf(fileRefOf('docs/b.md'), ds)).toBeUndefined()
    expect(boundDiscussionOf(fileRefOf('docs/a.md'), [{ id: 'D-9' }])).toBeUndefined()
  })
  it('路径归一化：./ 前缀两边都视为同一文件', () => {
    expect(boundDiscussionOf('file:./docs/a.md', ds)).toBe('D-1')
    expect(boundDiscussionOf(fileRefOf('docs/a.md'), [{ id: 'D-4', repoPath: './docs/a.md' }])).toBe('D-4')
  })
  it('不是文件引用的 ref（讨论、任务等）→ undefined', () => {
    expect(boundDiscussionOf('D-1', ds)).toBeUndefined()
    expect(boundDiscussionOf('TK-3', ds)).toBeUndefined()
  })
})

describe('normalizeFileRef 的 anyName（D-7：调用方明确给了路径时，没有扩展名的文件也算）', () => {
  it('默认只认带扩展名的路径与常见文件名；anyName 时任何文件名都认，其余规则（..、空白、特殊字符、绝对路径）不变', () => {
    expect(normalizeFileRef('scripts/deploy')).toBeNull()
    expect(normalizeFileRef('scripts/deploy', undefined, { anyName: true })).toEqual({ path: 'scripts/deploy' })
    expect(normalizeFileRef('scripts/deploy:3', undefined, { anyName: true })).toEqual({ path: 'scripts/deploy', line: 3 })
    expect(normalizeFileRef('Makefile', undefined, { anyName: true })).toEqual({ path: 'Makefile' })
    expect(normalizeFileRef('../etc/passwd', undefined, { anyName: true })).toBeNull()
    expect(normalizeFileRef('/etc/passwd', undefined, { anyName: true })).toBeNull()
    expect(normalizeFileRef('a b/c', undefined, { anyName: true })).toBeNull()
    expect(normalizeFileRef(`x;rm -rf`, undefined, { anyName: true })).toBeNull()
  })
})
