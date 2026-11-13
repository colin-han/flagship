// Vite 的 `?raw` 导入：把文件内容作为字符串打包进主进程（electron-vite 与 vitest 均支持）。
declare module '*.md?raw' {
  const content: string
  export default content
}
