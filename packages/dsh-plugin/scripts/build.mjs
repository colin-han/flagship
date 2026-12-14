// 构建 DSH 插件（D-108 M1）：
// - lib/index.js：host 插件（ESM）。board-core 打进包里；DSH 运行时包与 zod 不打包，运行时从 DSH 安装目录解析。
// - lib/client.js：浏览器端插件。先打成 CJS（react 用页面共享的那份），再包成 DSH 的 lazy-CJS 格式（window.__ModuleLoader__.load）。
import { readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'lib')
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

await rm(outDir, { recursive: true, force: true })

const common = { configFile: false, root, logLevel: 'warn', define: { 'process.env.NODE_ENV': '"production"' } }

await build({
  ...common,
  build: {
    outDir,
    emptyOutDir: false,
    minify: false,
    target: 'node24',
    lib: { entry: join(root, 'src/host/index.ts'), formats: ['es'], fileName: () => 'index.js' },
    rollupOptions: { external: [/^@deepseek-ai\//, 'zod', /^node:/] }
  }
})

await build({
  ...common,
  build: {
    outDir,
    emptyOutDir: false,
    minify: false,
    target: 'es2022',
    lib: { entry: join(root, 'src/client/index.tsx'), formats: ['cjs'], fileName: () => 'client.raw.cjs' },
    rollupOptions: { external: ['react', 'react/jsx-runtime'] }
  }
})

const raw = join(outDir, 'client.raw.cjs')
const body = await readFile(raw, 'utf8')
const wrapped = `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory:require=>{var module={exports:{}};var exports=module.exports;\n${body}\nreturn module.exports}});\n`
await writeFile(join(outDir, 'client.js'), wrapped)
await rm(raw)
console.log('built lib/index.js, lib/client.js')
