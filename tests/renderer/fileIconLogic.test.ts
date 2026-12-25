import { describe, expect, it } from 'vitest'
import { dirIconKindOf, fileIconKindOf, fileIconKindOfPath } from '../../src/renderer/fileIconLogic'

describe('fileIconKindOf（TK-571：文件树类型图标）', () => {
  it('每一类至少一个例子', () => {
    const cases: Array<[string, string]> = [
      ['App.tsx', 'code'],
      ['tool.py', 'code'],
      ['run.sh', 'script'],
      ['package.json', 'json'],
      ['config.yaml', 'config'],
      ['notes.md', 'markdown'],
      ['index.html', 'html'],
      ['site.css', 'style'],
      ['logo.png', 'image'],
      ['schema.sql', 'data'],
      ['backup.zip', 'archive'],
      ['app.lock', 'lock'],
      ['server.pem', 'secret'],
      ['.gitignore', 'git'],
      ['Dockerfile', 'container'],
      ['weird.xyz', 'file']
    ]
    for (const [name, kind] of cases) expect(fileIconKindOf(name), name).toBe(kind)
  })

  it('完整文件名优先于扩展名（Dockerfile、package.json、yarn.lock、.gitignore）', () => {
    expect(fileIconKindOf('Dockerfile')).toBe('container')
    expect(fileIconKindOf('package.json')).toBe('json')
    expect(fileIconKindOf('yarn.lock')).toBe('lock')
    expect(fileIconKindOf('.gitignore')).toBe('git')
    expect(fileIconKindOf('Makefile')).toBe('script')
    expect(fileIconKindOf('tsconfig.json')).toBe('json')
    expect(fileIconKindOf('docker-compose.yml')).toBe('container') // 扩展名 yml 本是 config，名字表优先
  })

  it('大小写不敏感：文件名与扩展名都不分大小写', () => {
    expect(fileIconKindOf('README.MD')).toBe('markdown')
    expect(fileIconKindOf('INDEX.HTML')).toBe('html')
    expect(fileIconKindOf('Logo.PNG')).toBe('image')
    expect(fileIconKindOf('DOCKERFILE')).toBe('container')
    expect(fileIconKindOf('Package.JSON')).toBe('json')
  })

  it('多个点：取最后一个点之后的扩展名', () => {
    expect(fileIconKindOf('a.test.ts')).toBe('code')
    expect(fileIconKindOf('archive.tar.gz')).toBe('archive')
    expect(fileIconKindOf('release.notes.md')).toBe('markdown')
    expect(fileIconKindOf('foo.lock')).toBe('lock')
  })

  it('没有扩展名：已知的无扩展名文件按名字判断，其余用通用图标', () => {
    expect(fileIconKindOf('LICENSE')).toBe('markdown')
    expect(fileIconKindOf('README')).toBe('markdown')
    expect(fileIconKindOf('notes')).toBe('file')
    expect(fileIconKindOf('trailing.')).toBe('file') // 末尾的点不算扩展名
  })

  it('以点开头的文件：.env 与 .env.* 是密钥配置，.*rc 是配置，其余隐藏文件用通用图标', () => {
    expect(fileIconKindOf('.env')).toBe('secret')
    expect(fileIconKindOf('.env.local')).toBe('secret')
    expect(fileIconKindOf('.env.production')).toBe('secret')
    expect(fileIconKindOf('.eslintrc')).toBe('config')
    expect(fileIconKindOf('.prettierrc')).toBe('config')
    expect(fileIconKindOf('.npmrc')).toBe('secret') // 名字表优先于 rc 规则：可能含 token
    expect(fileIconKindOf('.DS_Store')).toBe('file')
    expect(fileIconKindOf('.envrc.bak')).toBe('file') // 不是 .env 也不是 rc 结尾，扩展名 bak 不认识
  })

  it('fileIconKindOfPath 取 basename 再判断，路径里的目录名不影响', () => {
    expect(fileIconKindOfPath('src/main/Controller.TS')).toBe('code')
    expect(fileIconKindOfPath('docs.v2/readme')).toBe('markdown')
    expect(fileIconKindOfPath('config/.env')).toBe('secret')
    expect(fileIconKindOfPath('json/data')).toBe('file') // 目录名 json 不影响
  })

  it('dirIconKindOf：收起 / 展开两种文件夹图标', () => {
    expect(dirIconKindOf(false)).toBe('folder')
    expect(dirIconKindOf(true)).toBe('folder-open')
  })
})
