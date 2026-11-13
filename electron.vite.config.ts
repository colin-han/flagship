import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

const alias = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  // externalizeDeps：dependencies（含原生模块 node-pty）不打进 main 包，运行时从 node_modules 加载。
  main: { resolve: { alias }, build: { externalizeDeps: true } },
  preload: { resolve: { alias } },
  renderer: { resolve: { alias }, plugins: [react()] }
})
