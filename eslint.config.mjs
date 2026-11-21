import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'

export default tseslint.config(
  { ignores: ['out/**', 'dist/**', 'node_modules/**', '.superpowers/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs.recommended.rules
  },
  {
    // 手机远程页（mobile/，TK-268）：浏览器端原生 ES modules / service worker
    files: ['mobile/**/*.js'],
    languageOptions: {
      sourceType: 'module',
      globals: Object.fromEntries(
        [
          'window', 'document', 'location', 'history', 'navigator', 'indexedDB', 'crypto', 'fetch', 'btoa', 'atob', 'CSS', 'Response', 'self', 'caches', 'URL', 'URLSearchParams',
          'TextEncoder', 'TextDecoder', 'setTimeout', 'clearTimeout'
        ].map((n) => [n, 'readonly'])
      )
    }
  },
  {
    // 手机远程中继（relay/，TK-265）：Node ≥ 20 ES module，零依赖
    files: ['relay/**/*.mjs'],
    languageOptions: {
      sourceType: 'module',
      globals: Object.fromEntries(
        ['process', 'console', 'Buffer', 'URL', 'setTimeout', 'clearTimeout', 'fetch', 'Response'].map((n) => [n, 'readonly'])
      )
    }
  },
  {
    // CommonJS 脚本（Electron 宿主等）
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs', globals: { require: 'readonly', module: 'writable' } },
    rules: { '@typescript-eslint/no-require-imports': 'off' }
  },
  { rules: { '@typescript-eslint/no-explicit-any': 'error' } }
)
