import { describe, expect, it } from 'vitest'
import { absPathRegex, boundDiscussionOf, extractFileCandidates, fileRefOf, isBindableFile, normalizeFileRef, parseFileRef, previewKindByExt } from '../../src/shared/fileRefs'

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
    expect(isBindableFile('a.md')).toBe(true)
    expect(isBindableFile('a.htm')).toBe(true)
    expect(isBindableFile('a.ts')).toBe(false)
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
