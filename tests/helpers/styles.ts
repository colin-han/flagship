import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const ENTRY = join(__dirname, '..', '..', 'src', 'renderer', 'styles.css')

/** 样式入口里按顺序 @import 的文件（相对 src/renderer 的路径，保持声明顺序）。 */
export function styleImports(): string[] {
  const entry = readFileSync(ENTRY, 'utf8')
  return [...entry.matchAll(/^@import\s+'([^']+)';/gm)].map((m) => m[1])
}

/** 全部样式的文本：按 styles.css 的 @import 顺序拼接（TK-461 拆分后，样式测试读这个而不是单文件）。 */
export function allStyles(): string {
  return styleImports()
    .map((p) => readFileSync(join(dirname(ENTRY), p), 'utf8'))
    .join('')
}
