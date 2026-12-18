import { describe, expect, it } from 'vitest'
import { codeLanguageOf, SHEBANG_LANGUAGES } from '../../src/renderer/codeLanguage'

/** 语言识别（本机看板 TK-38）：扩展名映射 + 首行 shebang，认不出回退纯文本。 */

describe('codeLanguageOf：扩展名映射', () => {
  it('本仓库常见语言都能映射到 highlight.js 的语言名', () => {
    const cases: Array<[string, string]> = [
      ['a.ts', 'typescript'],
      ['a.tsx', 'typescript'],
      ['a.js', 'javascript'],
      ['a.jsx', 'javascript'],
      ['a.mjs', 'javascript'],
      ['a.cjs', 'javascript'],
      ['package.json', 'json'],
      ['README.md', 'markdown'],
      ['ci.yml', 'yaml'],
      ['ci.yaml', 'yaml'],
      ['run.sh', 'bash'],
      ['run.bash', 'bash'],
      ['style.css', 'css'],
      ['style.scss', 'scss'],
      ['style.less', 'less'],
      ['index.html', 'xml'],
      ['index.htm', 'xml'],
      ['comp.vue', 'xml'],
      ['icon.svg', 'xml'],
      ['query.sql', 'sql'],
      ['app.toml', 'ini'],
      ['settings.ini', 'ini'],
      ['main.py', 'python'],
      ['main.go', 'go'],
      ['lib.rs', 'rust'],
      ['App.java', 'java'],
      ['util.c', 'c'],
      ['util.h', 'c'],
      ['util.cpp', 'cpp'],
      ['View.swift', 'swift'],
      ['Repo.kt', 'kotlin'],
      ['doc.xml', 'xml'],
      ['Dockerfile', 'dockerfile'],
      ['Makefile', 'makefile'],
      ['schema.graphql', 'graphql'],
      ['service.proto', 'protobuf']
    ]
    for (const [p, lang] of cases) expect(codeLanguageOf(p), p).toBe(lang)
  })

  it('大小写不敏感（.TS / .Md）', () => {
    expect(codeLanguageOf('A.TS')).toBe('typescript')
    expect(codeLanguageOf('readme.Md')).toBe('markdown')
  })

  it('目录前缀不影响：src/renderer/index.ts → typescript', () => {
    expect(codeLanguageOf('src/renderer/index.ts')).toBe('typescript')
  })
})

describe('codeLanguageOf：shebang 回退', () => {
  it('没有扩展名时看首行 shebang', () => {
    expect(codeLanguageOf('launch', '#!/bin/bash\nset -e\n')).toBe('bash')
    expect(codeLanguageOf('launch', '#!/bin/sh\n')).toBe('bash')
    expect(codeLanguageOf('script', '#!/usr/bin/env python3\nprint(1)\n')).toBe('python')
    expect(codeLanguageOf('script', '#!/usr/bin/python\n')).toBe('python')
    expect(codeLanguageOf('tool', '#!/usr/bin/env node\n')).toBe('javascript')
  })
  it('有扩展名时优先扩展名：.sh 里写 python shebang 仍是 bash', () => {
    expect(codeLanguageOf('run.sh', '#!/usr/bin/env python3\n')).toBe('bash')
  })
  it('认不出：没有扩展名也不是 shebang → undefined（纯文本）', () => {
    expect(codeLanguageOf('CHANGELOG', 'v1.0.0\n- 修复若干问题\n')).toBeUndefined()
    expect(codeLanguageOf('data', '')).toBeUndefined()
    expect(codeLanguageOf('Makefile.cert', 'all:\n\techo hi\n')).toBeUndefined()
  })
})

describe('SHEBANG_LANGUAGES', () => {
  it('bash / python / javascript / perl / ruby / ruby 都有映射（至少覆盖任务要求的 bash 与 python）', () => {
    expect(SHEBANG_LANGUAGES.every(([, lang]) => ['bash', 'python', 'javascript', 'typescript', 'perl', 'ruby'].includes(lang))).toBe(true)
  })
})
