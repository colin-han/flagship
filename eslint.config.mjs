import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'

export default tseslint.config(
  { ignores: ['out/**', 'dist/**', 'node_modules/**', '.superpowers/**', 'packages/*/lib/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/renderer/**/*.{ts,tsx}', 'demo/src/**/*.{ts,tsx}', 'packages/dsh-plugin/src/client/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs.recommended.rules
  },
  {
    // CommonJS 脚本（Electron 宿主等）
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs', globals: { require: 'readonly', module: 'writable' } },
    rules: { '@typescript-eslint/no-require-imports': 'off' }
  },
  {
    // 看板核心包（D-108 M0）：只放纯规则，不依赖 app 源码、Electron、终端与文件系统 / 子进程（存储经 StoragePort 由宿主实现）
    files: ['packages/board-core/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: ['electron', 'node-pty', 'fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'child_process', 'node:child_process'].map((name) => ({ name, message: 'board-core 不能依赖 Electron / 终端 / 文件系统 / 子进程' })),
          patterns: [{ group: ['**/src/main/**', '**/src/shared/**', '**/src/renderer/**', '**/src/preload/**', '@shared/*'], message: 'board-core 不能 import app 源码（src/**）' }]
        }
      ]
    }
  },
  {
    // DSH 插件（D-108 M1）：独立发布的包，不能 import Flagship app 源码；构建脚本是 Node ES module
    files: ['packages/dsh-plugin/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [{ group: ['**/src/main/**', '**/src/shared/**', '**/src/renderer/**', '**/src/preload/**', '@shared/*'], message: 'DSH 插件不能 import app 源码（src/**）' }] }]
    }
  },
  {
    files: ['packages/dsh-plugin/scripts/**/*.mjs'],
    languageOptions: { sourceType: 'module', globals: { console: 'readonly' } }
  },
  { rules: { '@typescript-eslint/no-explicit-any': 'error' } }
)
