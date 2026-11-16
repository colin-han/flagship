import { useEffect, useState } from 'react'

/**
 * 发布分支选择：列出仓库的本地与远端分支；空值表示"与主工作分支相同"。
 * 当前值不在列表里（分支已删除 / 仓库暂不可读）时仍保留为一个选项，避免静默丢失。
 */
export function ReleaseBranchSelect({ repoPath, value, onChange, disabled }: { repoPath: string; value: string; onChange: (v: string) => void; disabled?: boolean }): React.JSX.Element {
  const [branches, setBranches] = useState<string[]>([])
  useEffect(() => {
    const path = repoPath.trim()
    if (path === '') return
    let alive = true
    window.flagship
      .listRepoBranches(path)
      .then((list) => alive && setBranches(list))
      .catch(() => alive && setBranches([]))
    return () => {
      alive = false
    }
  }, [repoPath])
  const shown = repoPath.trim() === '' ? [] : branches
  const options = value !== '' && !shown.includes(value) ? [value, ...shown] : shown
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} aria-label="发布分支">
      <option value="">（留空：与主工作分支相同）</option>
      {options.map((b) => (
        <option key={b} value={b}>
          {b}
        </option>
      ))}
    </select>
  )
}
