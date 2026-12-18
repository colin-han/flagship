/**
 * 代码视图的语言识别（本机看板 TK-38）：按文件路径的扩展名映射到 highlight.js 的语言名；
 * 没有扩展名时看首行 shebang。认不出返回 undefined（调用方按纯文本显示，不着色、不报错）。
 * 纯函数，便于单测。
 */

/** 已注册到 lowlight 的语言名集合（codeHighlight.ts 注册了这些；这里只出其中的名字）。 */
export type CodeLanguage =
  | 'typescript'
  | 'javascript'
  | 'json'
  | 'markdown'
  | 'yaml'
  | 'bash'
  | 'css'
  | 'scss'
  | 'less'
  | 'xml'
  | 'sql'
  | 'ini'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'c'
  | 'cpp'
  | 'swift'
  | 'kotlin'
  | 'dockerfile'
  | 'makefile'
  | 'graphql'
  | 'protobuf'
  | 'perl'
  | 'ruby'

/** 扩展名（小写）→ 语言。覆盖本仓库与常见配置 / 源码文件（任务列出的全集）。 */
const EXT_LANGUAGES: Readonly<Record<string, CodeLanguage>> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  md: 'markdown',
  markdown: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'xml',
  htm: 'xml',
  vue: 'xml',
  xml: 'xml',
  svg: 'xml',
  sql: 'sql',
  toml: 'ini',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  properties: 'ini',
  py: 'python',
  pyi: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  swift: 'swift',
  kt: 'kotlin',
  kts: 'kotlin',
  dockerfile: 'dockerfile',
  mk: 'makefile',
  graphql: 'graphql',
  gql: 'graphql',
  proto: 'protobuf'
}

/** 无扩展名文件的整名匹配（Dockerfile / Makefile 常没有点）。 */
const NAME_LANGUAGES: Readonly<Record<string, CodeLanguage>> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile'
}

/** shebang 解释器路径的关键词 → 语言（按匹配优先级排列；含 /bin/bash、/usr/bin/env python3 这类写法）。 */
export const SHEBANG_LANGUAGES: ReadonlyArray<readonly [RegExp, CodeLanguage]> = [
  [/(^|[\s/])(ba|z|k)?sh(\s|$)/, 'bash'],
  [/(^|[\s/])python\d?(\s|$)/, 'python'],
  [/(^|[\s/])node(\s|$)/, 'javascript'],
  [/(^|[\s/])(ts-node|tsx|deno)(\s|$)/, 'typescript'],
  [/(^|[\s/])perl(\s|$)/, 'perl'],
  [/(^|[\s/])ruby(\s|$)/, 'ruby']
]

/** 路径 → 语言：扩展名优先，其次 shebang；认不出 undefined。content 只在无扩展名时读首行。 */
export function codeLanguageOf(path: string, content?: string): CodeLanguage | undefined {
  const name = path.split('/').pop() ?? path
  const dot = name.lastIndexOf('.')
  if (dot > 0) {
    const ext = name.slice(dot + 1).toLowerCase()
    const byExt = EXT_LANGUAGES[ext]
    if (byExt !== undefined) return byExt
  }
  const byName = NAME_LANGUAGES[name.toLowerCase()]
  if (byName !== undefined) return byName
  const first = (content ?? '').split('\n')[0]?.trim() ?? ''
  if (first.startsWith('#!')) {
    for (const [re, lang] of SHEBANG_LANGUAGES) {
      if (re.test(first.slice(2))) return lang
    }
  }
  return undefined
}
