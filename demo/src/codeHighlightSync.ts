import { highlightLinesSafe, type CodeToken } from '../../src/renderer/codeHighlight'

export type { CodeToken }

/** 替换 src/renderer/codeHighlightClient.ts：接口相同，不用 Web Worker（file:// 页面里起不来）。 */
export const requestHighlight = (code: string, language: string): Promise<CodeToken[][] | undefined> => Promise.resolve(highlightLinesSafe(code, language))
