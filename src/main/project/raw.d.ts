// Vite 的 `?raw` 导入：把文件内容作为字符串打包进主进程（electron-vite 与 vitest 均支持）。
declare module '*.md?raw' {
  const content: string
  export default content
}

// Vite 的 `import.meta.glob`（eager + `?raw`）：构建时把目录下的 md 作为字符串打进主进程包（不依赖运行时文件路径与打包资源配置）。
interface ImportMeta {
  glob(pattern: string, options: { query: '?raw'; import: 'default'; eager: true }): Record<string, string>
}
