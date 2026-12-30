import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { IntegrationDirInfo } from '@shared/integrationDir'

/**
 * 主工作目录（检出主工作分支的目录，本机看板 TK-47）的界面侧缓存：文件页显示「正在浏览的目录与分支」、Markdown 里识别主工作目录绝对路径的文件链接。
 * 路径由主进程解析（`window.flagship.integrationDirInfo`），界面不自己拼——主工作目录不一定等于项目的仓库目录 repoPath。
 * 按项目缓存 30 秒（每次取都要起 git 进程，Markdown 渲染很频繁）；同一项目同时只发一次请求。
 */

/** 缓存多久之内直接用 */
export const INTEGRATION_DIR_TTL_MS = 30_000

interface Entry {
  info: IntegrationDirInfo
  at: number
}

const cache = new Map<string, Entry>()
const pending = new Map<string, Promise<IntegrationDirInfo | undefined>>()
const listeners = new Set<() => void>()

/** 测试用：清空缓存。 */
export function resetIntegrationDirCache(): void {
  cache.clear()
  pending.clear()
}

/** 主进程是否提供主工作目录信息（测试里的假 window.flagship 可能没有这个接口）。 */
export const integrationDirSupported = (): boolean => typeof window.flagship.integrationDirInfo === 'function'

const notify = (): void => {
  for (const l of listeners) l()
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

/**
 * 取项目的主工作目录信息：缓存没过期直接用，否则问主进程（force 时即使没过期也重新问）。
 * 主进程按窗口绑定的项目回答；不是要的项目（切项目的瞬间）或失败时返回 undefined，不缓存。
 */
export function loadIntegrationDir(slug: string, opts: { force?: boolean } = {}): Promise<IntegrationDirInfo | undefined> {
  const hit = cache.get(slug)
  if (!opts.force && hit && Date.now() - hit.at < INTEGRATION_DIR_TTL_MS) return Promise.resolve(hit.info)
  const inflight = pending.get(slug)
  if (inflight) return inflight
  if (!integrationDirSupported()) return Promise.resolve(undefined)
  const p = window.flagship
    .integrationDirInfo()
    .then((info) => {
      if (info.slug !== slug) return undefined
      cache.set(slug, { info, at: Date.now() })
      return info
    })
    .catch((): undefined => undefined)
    .finally(() => {
      pending.delete(slug)
      notify()
    })
  pending.set(slug, p)
  return p
}

/** 当前项目的主工作目录信息（同步读缓存；还没有为 undefined）。 */
export function integrationDirOf(slug: string): IntegrationDirInfo | undefined {
  return cache.get(slug)?.info
}

/** 缓存里没有这个项目、或已经过期：需要重新向主进程取。 */
export function integrationDirStale(slug: string): boolean {
  const hit = cache.get(slug)
  return hit === undefined || Date.now() - hit.at >= INTEGRATION_DIR_TTL_MS
}

/** 当前项目作为文件根目录的主工作目录：主进程提供这个接口时只认它（还没取到为 undefined）；旧接口 / 测试的假环境退回仓库目录。 */
export function fileRootOf(slug: string, repoPath: string | undefined): string | undefined {
  return integrationDirSupported() ? integrationDirOf(slug)?.dir : repoPath
}

/**
 * 订阅项目的主工作目录信息：缓存里没有或已过期就向主进程取一次；返回当前值（可能先是 undefined）。
 * refreshToken 变化时（调用方刷新了自己的数据，比如文件树重新读了文件列表）也重新问一次主进程，不让这行信息落后于数据。
 */
export function useIntegrationDir(slug: string, refreshToken?: unknown): IntegrationDirInfo | undefined {
  const current = useSyncExternalStore(subscribe, () => cache.get(slug)?.info, () => undefined)
  // 没有或已过期就取一次（每次渲染都会重新判断：调用方因为别的数据到了而重渲染时，过期的缓存会顺带刷新）
  const stale = integrationDirStale(slug)
  useEffect(() => {
    void loadIntegrationDir(slug)
  }, [slug, stale])
  const seenToken = useRef(false)
  useEffect(() => {
    // 第一次渲染由上面的 effect 负责；之后 refreshToken 每变一次就强制重问（同时发出的请求会合并）
    if (!seenToken.current) seenToken.current = true
    else void loadIntegrationDir(slug, { force: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在 refreshToken 变化时重问
  }, [refreshToken])
  return current
}
