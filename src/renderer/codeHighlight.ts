/**
 * 代码视图的语法着色（本机看板 TK-38）：lowlight（highlight.js 核心，同步、离线、语言按需注册）。
 * 整段高亮成 hast 后按 `\n` 拆成每行的 token 列表——跨行的语法结构（块注释、多行字符串）在每一行都正确标注，
 * CodeView 的行号、指定行高亮、复制纯文本等行为不变。纯函数，便于单测。
 */
import { createLowlight } from 'lowlight'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import css from 'highlight.js/lib/languages/css'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import go from 'highlight.js/lib/languages/go'
import graphql from 'highlight.js/lib/languages/graphql'
import ini from 'highlight.js/lib/languages/ini'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import kotlin from 'highlight.js/lib/languages/kotlin'
import less from 'highlight.js/lib/languages/less'
import makefile from 'highlight.js/lib/languages/makefile'
import markdown from 'highlight.js/lib/languages/markdown'
import perl from 'highlight.js/lib/languages/perl'
import protobuf from 'highlight.js/lib/languages/protobuf'
import python from 'highlight.js/lib/languages/python'
import ruby from 'highlight.js/lib/languages/ruby'
import rust from 'highlight.js/lib/languages/rust'
import scss from 'highlight.js/lib/languages/scss'
import sql from 'highlight.js/lib/languages/sql'
import swift from 'highlight.js/lib/languages/swift'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'

type LanguageName =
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

// 语言按需注册（不用 highlight.js 全量包）：离线可用，包体只含下面这些语法。
type Lowlight = ReturnType<typeof createLowlight>
let lowlight: Lowlight | undefined
const ensure = (): Lowlight => {
  lowlight ??= createLowlight({
    typescript,
    javascript,
    json,
    markdown,
    yaml,
    bash,
    css,
    scss,
    less,
    xml,
    sql,
    ini,
    python,
    go,
    rust,
    java,
    c,
    cpp,
    swift,
    kotlin,
    dockerfile,
    makefile,
    graphql,
    protobuf,
    perl,
    ruby
  })
  return lowlight
}

/** 一行里的一个着色片段：text 是原文片段（拼回 = 整行原文），cls 是 highlight.js 的类名（如 hljs-keyword）。 */
export interface CodeToken {
  text: string
  cls?: string[]
}

interface HastNode {
  type: string
  value?: string
  tagName?: string
  properties?: { className?: Array<string | number> }
  children?: HastNode[]
}

/**
 * 整段代码 → 每行的 token 列表（行数与 `code.split('\n')` 一致；拼回每行 = 原文）。
 * 语言未注册时抛错，调用方（CodeView）用 codeLanguageOf 的结果调用，不会遇到未注册名。
 */
export function highlightToLines(code: string, language: LanguageName): CodeToken[][] {
  const root = ensure().highlight(language, code)
  const lines: CodeToken[][] = [[]]
  const walk = (nodes: HastNode[], cls: string[] | undefined): void => {
    for (const n of nodes) {
      if (typeof n.value === 'string') {
        // 文本节点按 \n 拆进各行；类名继承自祖先 span
        const parts = n.value.split('\n')
        parts.forEach((part, i) => {
          if (i > 0) lines.push([])
          if (part !== '') lines[lines.length - 1]?.push(cls === undefined ? { text: part } : { text: part, cls })
        })
      } else if (Array.isArray(n.children)) {
        const next = [...(cls ?? []), ...(n.properties?.className ?? []).map(String)]
        walk(n.children, next.length > 0 ? next : undefined)
      }
    }
  }
  walk(root.children as HastNode[], undefined)
  return lines
}

/** 出错（语言不存在 / 语法异常）时返回 undefined，调用方按纯文本显示——识别不出的内容不能报错。 */
export function highlightLinesSafe(code: string, language: string): CodeToken[][] | undefined {
  try {
    return highlightToLines(code, language as LanguageName)
  } catch {
    return undefined
  }
}
