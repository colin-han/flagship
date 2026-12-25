/**
 * 从 html 源码里提取页面上的文字（TK-569，复制 html 讨论主题用）：纯字符串处理，不建 DOM、不执行任何脚本。
 * 块级元素分行、表格单元格用制表符分隔、pre 原样保留；脚本生成的内容与 CSS 隐藏状态不在考虑范围内。
 */

/** 连同内容一起丢掉的元素 */
const DROPPED = /<(head|script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi
/** 一个标签；属性值里可以有 `>` */
const TAG = /<\/?[a-zA-Z][^\s/>]*(?:"[^"]*"|'[^']*'|[^'">])*>/g
const BLOCK = /^(address|article|aside|blockquote|body|br|caption|dd|div|dl|dt|figcaption|figure|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|tfoot|thead|tr|ul)$/
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', hellip: '…', mdash: '—', ndash: '–', times: '×', larr: '←', rarr: '→', copy: '©' }

const decode = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, name: string) => {
    if (name[0] !== '#') return ENTITIES[name] ?? all
    const code = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return code <= 0x10ffff ? String.fromCodePoint(code) : all
  })

export function htmlToText(html: string): string {
  const source = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(DROPPED, '')
    .replace(/<![a-z][^>]*>/gi, '')
  let out = ''
  let pre = false
  /** 源码里的空白折叠成一个空格，行首不带 */
  const addText = (raw: string): void => {
    if (pre) {
      out += decode(raw)
      return
    }
    let text = raw.replace(/[ \t\r\n\f]+/g, ' ')
    if (out === '' || /[\n\t ]$/.test(out)) text = text.replace(/^ /, '')
    out += decode(text)
  }
  const newline = (): void => {
    out = out.replace(/ +$/, '')
    if (out !== '' && !out.endsWith('\n')) out += '\n'
  }
  let last = 0
  for (const m of source.matchAll(TAG)) {
    addText(source.slice(last, m.index))
    last = m.index + m[0].length
    const closing = m[0].startsWith('</')
    const name = /^<\/?([^\s/>]+)/.exec(m[0])?.[1]?.toLowerCase() ?? ''
    if (BLOCK.test(name)) newline()
    else if ((name === 'td' || name === 'th') && !closing && out !== '' && !out.endsWith('\n')) out = `${out.replace(/ +$/, '')}\t`
    if (name === 'pre') pre = !closing
  }
  addText(source.slice(last))
  return out.replace(/^\n+|\s+$/g, '')
}
