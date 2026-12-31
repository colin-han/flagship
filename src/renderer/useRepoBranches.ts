import { useCallback, useEffect, useRef, useState } from 'react'
import { MAIN_REPO, type RepoBranchCheck } from '@shared/repoBranch'
import { errMsg } from './newProjectLogic'
import { newSubRepoForm, sortSubRepos, type SubRepoForm } from './subReposLogic'

interface Choice {
  remote?: string
  lastFetch?: boolean
  /** 点了几次重试 */
  tries: number
}

export interface RepoBranches {
  main: RepoBranchCheck | undefined
  subs: SubRepoForm[]
  scanError: string | null
  checkOf: (path: string) => RepoBranchCheck | undefined
  /** 重新检查；可以改用别的远端，或按上次拉取的结果继续 */
  retry: (path: string, o?: { remote?: string; lastFetch?: boolean }) => void
  setSubs: (list: SubRepoForm[]) => void
  mainRemote: string | undefined
  /** 按上次拉取的结果继续的仓库 */
  lastFetch: string[]
}

/** 创建页：列出子仓库，并逐个联网查主仓库和子仓库的工作分支。localKey 变了（本地分支有增减）主仓库重查。 */
export function useRepoBranches(o: { repoPath: string; worktreeRoot: string; branch: string; enabled: boolean; localKey: string }): RepoBranches {
  const { repoPath, worktreeRoot, enabled, localKey } = o
  const branch = o.branch.trim()
  const [subs, setSubs] = useState<{ repo: string; list: SubRepoForm[] }>({ repo: '', list: [] })
  const [scanError, setScanError] = useState<string | null>(null)
  const [choices, setChoices] = useState<{ repo: string; map: Record<string, Choice> }>({ repo: '', map: {} })
  const [checks, setChecks] = useState<Record<string, { key: string; check: RepoBranchCheck }>>({})
  const started = useRef<Record<string, string>>({})

  // 输入停顿 500ms 后再扫描、再联网
  useEffect(() => {
    if (!enabled) return
    let alive = true
    const t = setTimeout(() => {
      window.flagship
        .repoSubRepos(repoPath, worktreeRoot || undefined)
        .then((found) => {
          if (!alive) return
          setScanError(null)
          setSubs((s) => {
            const old = s.repo === repoPath ? s.list : []
            const auto = found.map((p) => ({ ...(old.find((r) => r.path === p) ?? newSubRepoForm(p, false)), manual: false }))
            return { repo: repoPath, list: sortSubRepos([...auto, ...old.filter((r) => r.manual && !found.includes(r.path))]) }
          })
        })
        .catch((e: unknown) => alive && setScanError(errMsg(e)))
    }, 500)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [repoPath, worktreeRoot, enabled])

  const list = enabled && subs.repo === repoPath ? subs.list : []
  const mine = choices.repo === repoPath ? choices.map : {}
  const keyOf = (path: string): string => JSON.stringify([repoPath, path, branch, mine[path] ?? null, path === MAIN_REPO ? localKey : ''])
  const wanted = enabled && branch !== '' ? [MAIN_REPO, ...list.map((r) => r.path)] : []
  const wantedKey = JSON.stringify(wanted.map((p) => [p, keyOf(p), mine[p]?.remote ?? '', mine[p]?.lastFetch === true]))

  useEffect(() => {
    const t = setTimeout(() => {
      for (const [path, key, remote, lastFetch] of JSON.parse(wantedKey) as Array<[string, string, string, boolean]>) {
        if (started.current[path] === key) continue
        started.current[path] = key
        window.flagship
          .repoBranchCheck({ repoPath, path, branch, ...(remote ? { remote } : {}), ...(lastFetch ? { lastFetch } : {}) })
          .catch((e: unknown): RepoBranchCheck => ({ state: 'error', branch, remotes: [], reason: errMsg(e) }))
          // 慢的旧结果不盖掉新的
          .then((check) => started.current[path] === key && setChecks((c) => ({ ...c, [path]: { key, check } })))
      }
    }, 500)
    return () => clearTimeout(t)
    // repoPath、branch 已经在 wantedKey 里
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantedKey])

  const checkOf = (path: string): RepoBranchCheck | undefined => (checks[path]?.key === keyOf(path) ? checks[path].check : undefined)
  const retry = useCallback(
    (path: string, r: { remote?: string; lastFetch?: boolean } = {}): void =>
      setChoices((c) => {
        const map = c.repo === repoPath ? c.map : {}
        const old = map[path]
        const remote = r.remote ?? old?.remote
        return { repo: repoPath, map: { ...map, [path]: { tries: (old?.tries ?? 0) + 1, ...(remote ? { remote } : {}), ...(r.lastFetch ? { lastFetch: true } : {}) } } }
      }),
    [repoPath]
  )
  return {
    main: checkOf(MAIN_REPO),
    subs: list.map((r) => ({ ...r, remote: mine[r.path]?.remote ?? '' })),
    scanError: enabled ? scanError : null,
    checkOf,
    retry,
    setSubs: (l) => setSubs({ repo: repoPath, list: sortSubRepos(l) }),
    mainRemote: mine[MAIN_REPO]?.remote,
    lastFetch: wanted.filter((p) => mine[p]?.lastFetch === true)
  }
}
