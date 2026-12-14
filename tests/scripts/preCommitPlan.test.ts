import { describe, expect, it } from 'vitest'
import { planPreCommit } from '../../scripts/pre-commit-plan.mjs'

describe('planPreCommit（TK-188）', () => {
  it('ts / tsx 暂存：lint 这些文件并跑 typecheck', () => {
    const p = planPreCommit(['src/a.ts', 'src/renderer/B.tsx', 'README.md'])
    expect(p).toEqual({ lint: ['src/a.ts', 'src/renderer/B.tsx'], typecheck: true })
  })
  it('workspace 包（packages/**，D-108）的 ts 文件同样 lint 并跑 typecheck', () => {
    expect(planPreCommit(['packages/board-core/src/blocked.ts', 'packages/board-core/package.json'])).toEqual({ lint: ['packages/board-core/src/blocked.ts'], typecheck: true })
  })
  it('纯文档 / 提示词 / package.json 提交：都不跑', () => {
    expect(planPreCommit(['docs/a.md', 'resources/prompts/x.md', 'package.json', '.gitignore'])).toEqual({ lint: [], typecheck: false })
  })
  it('只改 mjs 脚本：lint 但不跑 typecheck；改 tsconfig：跑 typecheck 不 lint', () => {
    expect(planPreCommit(['scripts/a.mjs'])).toEqual({ lint: ['scripts/a.mjs'], typecheck: false })
    expect(planPreCommit(['tsconfig.node.json'])).toEqual({ lint: [], typecheck: true })
  })
  it('合并提交一律跳过', () => {
    expect(planPreCommit(['src/a.ts'], { merging: true })).toEqual({ lint: [], typecheck: false })
  })
})
