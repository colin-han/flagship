/**
 * 文件树行的类型图标（TK-571）：根据文件名决定图标种类。纯函数，不依赖 React，便于单测。
 * 判断顺序：完整文件名（如 Dockerfile、package.json、.gitignore）→ 特殊名字规则（.env*、.*rc）→ 扩展名（不分大小写，取最后一个点之后的部分）→ 通用文件。
 * 以后加类型只改下面的表。
 */

export type FileIconKind =
  | 'folder'
  | 'folder-open'
  | 'code'
  | 'script'
  | 'json'
  | 'config'
  | 'markdown'
  | 'html'
  | 'style'
  | 'image'
  | 'data'
  | 'archive'
  | 'lock'
  | 'secret'
  | 'git'
  | 'container'
  | 'file'

/** 完整文件名（小写）→ 种类。优先于扩展名。 */
const BY_NAME: Readonly<Record<string, FileIconKind>> = {
  dockerfile: 'container',
  'docker-compose.yml': 'container',
  'docker-compose.yaml': 'container',
  '.dockerignore': 'container',
  makefile: 'script',
  '.gitignore': 'git',
  '.gitattributes': 'git',
  '.gitmodules': 'git',
  '.git-blame-ignore-revs': 'git',
  'package.json': 'json',
  'tsconfig.json': 'json',
  'package-lock.json': 'lock',
  'yarn.lock': 'lock',
  'pnpm-lock.yaml': 'lock',
  'bun.lockb': 'lock',
  'cargo.lock': 'lock',
  'gemfile.lock': 'lock',
  'poetry.lock': 'lock',
  'composer.lock': 'lock',
  'go.sum': 'lock',
  'id_rsa': 'secret',
  'id_ed25519': 'secret',
  '.npmrc': 'secret',
  '.netrc': 'secret',
  readme: 'markdown',
  license: 'markdown',
  changelog: 'markdown'
}

/** 扩展名（小写，不带点）→ 种类。 */
const BY_EXT: Readonly<Record<string, FileIconKind>> = {
  // 代码
  ts: 'code', tsx: 'code', mts: 'code', cts: 'code', js: 'code', jsx: 'code', mjs: 'code', cjs: 'code',
  py: 'code', java: 'code', kt: 'code', kts: 'code', go: 'code', rs: 'code', rb: 'code', php: 'code',
  c: 'code', h: 'code', cc: 'code', cpp: 'code', cxx: 'code', hpp: 'code', cs: 'code', swift: 'code',
  m: 'code', mm: 'code', scala: 'code', dart: 'code', lua: 'code', vue: 'code', svelte: 'code',
  // 脚本
  sh: 'script', bash: 'script', zsh: 'script', fish: 'script', ps1: 'script', bat: 'script', cmd: 'script',
  // JSON / 配置
  json: 'json', jsonc: 'json', json5: 'json',
  yaml: 'config', yml: 'config', toml: 'config', ini: 'config', cfg: 'config', conf: 'config',
  xml: 'config', plist: 'config', properties: 'config', editorconfig: 'config',
  // 文档 / 文本
  md: 'markdown', markdown: 'markdown', mdx: 'markdown', txt: 'markdown', rst: 'markdown', adoc: 'markdown', log: 'markdown',
  // 网页 / 样式
  html: 'html', htm: 'html',
  css: 'style', scss: 'style', sass: 'style', less: 'style', styl: 'style',
  // 图片
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', ico: 'image',
  bmp: 'image', tif: 'image', tiff: 'image', heic: 'image', avif: 'image',
  // 数据库 / 数据
  sql: 'data', db: 'data', sqlite: 'data', sqlite3: 'data', csv: 'data', tsv: 'data', parquet: 'data',
  graphql: 'data', gql: 'data', prisma: 'data',
  // 压缩包
  zip: 'archive', tar: 'archive', gz: 'archive', tgz: 'archive', bz2: 'archive', xz: 'archive', '7z': 'archive', rar: 'archive', jar: 'archive', war: 'archive',
  // 锁文件
  lock: 'lock',
  // 密钥 / 证书
  pem: 'secret', key: 'secret', p12: 'secret', pfx: 'secret', jks: 'secret', keystore: 'secret', crt: 'secret', cer: 'secret',
  // Git 相关
  patch: 'git', diff: 'git'
}

/** 没有扩展名时的 dotfile 或以 rc 结尾的配置（如 .eslintrc、.prettierrc、.nvmrc）。 */
const isRcConfig = (name: string): boolean => /^\.[^.]*rc$/.test(name)

/** 文件名（不含目录）→ 图标种类。name 为 basename；大小写不敏感。 */
export function fileIconKindOf(name: string): FileIconKind {
  const lower = name.toLowerCase()
  const byName = BY_NAME[lower]
  if (byName !== undefined) return byName
  // .env、.env.local、.env.production 等环境配置：含密钥，单独的图标
  if (lower === '.env' || lower.startsWith('.env.')) return 'secret'
  if (isRcConfig(lower)) return 'config'
  const dot = lower.lastIndexOf('.')
  // dot <= 0：没有扩展名（或只是以点开头的隐藏文件，已在上面按名字判断过）
  if (dot <= 0 || dot === lower.length - 1) return 'file'
  return BY_EXT[lower.slice(dot + 1)] ?? 'file'
}

/** 从完整路径取 basename 再判断种类（文件树行、筛选结果都用它）。 */
export function fileIconKindOfPath(path: string): FileIconKind {
  return fileIconKindOf(path.slice(path.lastIndexOf('/') + 1))
}

/** 目录行的图标：收起 / 展开两种。 */
export function dirIconKindOf(open: boolean): FileIconKind {
  return open ? 'folder-open' : 'folder'
}
