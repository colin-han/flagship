/**
 * 把一份演示剧本构建成单个自包含的 HTML（D-115）：双击即可在浏览器里打开，不需要服务器和网络。
 *
 *   volta run yarn demo:build <剧本文件 .ts/.mjs/.json> <输出目录> [--name <文件名，缺省 index.html>]
 *
 * 只写输出目录，不碰 out/，也不进 app 安装包。
 */
import { Buffer } from 'node:buffer'
import console from 'node:console'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { build, runnerImport } from 'vite'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const alias = { '@shared': resolve(root, 'src/shared') }

function parseArgs(argv) {
  const args = [...argv]
  let name = 'index.html'
  const i = args.indexOf('--name')
  if (i >= 0) name = args.splice(i, 2)[1] ?? ''
  if (args.length !== 2 || !/^[^/\\]+\.html$/.test(name)) throw new Error('用法：yarn demo:build <剧本文件> <输出目录> [--name <文件名>.html]')
  return { scriptFile: resolve(args[0]), outDir: resolve(args[1]), name }
}

async function loadScript(file) {
  if (file.endsWith('.json')) return JSON.parse(await readFile(file, 'utf8'))
  const { module } = await runnerImport(file, { configFile: false, root, logLevel: 'error', resolve: { alias } })
  if (!module.default) throw new Error(`${file} 没有默认导出剧本`)
  return module.default
}

/** 网页打开时没有服务器，模块 Worker 起不来：语法着色改用同步实现。 */
const syncHighlight = {
  name: 'demo-sync-highlight',
  enforce: 'pre',
  resolveId: (source) => (/\/codeHighlightClient$/.test(source) ? join(here, 'src/codeHighlightSync.ts') : null)
}

async function bundle() {
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  // runnerImport 会把 NODE_ENV 设成 development，React 插件据此选开发版 JSX
  process.env.NODE_ENV = 'production'
  const result = await build({
    configFile: false,
    mode: 'production',
    root,
    logLevel: 'warn',
    plugins: [syncHighlight, react()],
    resolve: { alias },
    define: { __BUILD_COMMIT__: JSON.stringify('demo'), __APP_VERSION__: JSON.stringify(version), 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      write: false,
      cssCodeSplit: false,
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      chunkSizeWarningLimit: Number.MAX_SAFE_INTEGER,
      modulePreload: false,
      // 单个经典脚本：file:// 下浏览器不允许加载 ES module，动态 import（mermaid）也要并进来
      lib: { entry: join(here, 'src/main.tsx'), formats: ['iife'], name: 'FlagshipDemo', fileName: 'demo' }
    }
  })
  const files = (Array.isArray(result) ? result : [result]).flatMap((r) => r.output)
  const js = files.filter((f) => f.type === 'chunk')
  const css = files.filter((f) => f.type === 'asset' && f.fileName.endsWith('.css'))
  const rest = files.filter((f) => !js.includes(f) && !css.includes(f))
  if (js.length !== 1 || rest.length > 0) throw new Error(`产物没有合并成一个脚本：${files.map((f) => f.fileName).join('、')}`)
  return { js: js[0].code, css: css.map((f) => String(f.source)).join('\n') }
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
/** 内嵌脚本里不能出现 </script 与 <!--：只会出现在字符串 / 正则里，转义后含义不变。 */
const inlineJs = (s) => s.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '\\x3C!--')
const inlineCss = (s) => s.replace(/<\/(style)/gi, '<\\/$1')

const { scriptFile, outDir, name } = parseArgs(process.argv.slice(2))
const script = await loadScript(scriptFile)
const { module: state } = await runnerImport(join(here, 'src/state.ts'), { configFile: false, root, logLevel: 'error', resolve: { alias } })
const { acts, steps } = state.checkScript(script)
const { js, css } = await bundle()

// 用 () => 替换，避免内容里的 $& 被当成替换模式；CSP 禁止一切网络请求
const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(script.title)}</title>
<style>${inlineCss(css)}</style>
</head>
<body class="demo">
<div id="demo-stage"></div>
<div id="demo-controls"></div>
<script type="application/json" id="demo-script">${JSON.stringify(script).replace(/</g, '\\u003c')}</script>
<script>${inlineJs(js)}</script>
</body>
</html>
`
await mkdir(outDir, { recursive: true })
const out = join(outDir, name)
await writeFile(out, html)
console.log(`已生成 ${out}（${acts} 幕 ${steps} 步，${(Buffer.byteLength(html) / 1024 / 1024).toFixed(1)} MB）`)
