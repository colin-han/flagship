import { useEffect, useState } from 'react'
import { APP_NAME } from '@shared/version'
import { titleBarText } from '@shared/titleBar'
import type { StatusScope } from '../titleStatusLogic'
import iconUrl from '../../../resources/icon/flagship.svg'
import { TitleBarStatus } from './TitleBarStatus'

const isMac = (): boolean => typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)

/** 窗口是否全屏：macOS 全屏时系统按钮隐藏，header 不再给它们留空（TK-494）；状态由主进程推送。 */
function useFullscreen(): boolean {
  const [full, setFull] = useState(false)
  useEffect(() => window.flagship.onWindowFullScreen(setFull), [])
  return full
}

/**
 * 自绘窗口标题栏（TK-494）：〈系统按钮留白〉〈Flagship 图标〉- 项目名。
 * 整条可拖动窗口（双击行为由系统处理）；title 为空（没有打开项目 / 新建项目页）时只显示「Flagship」。
 * 右侧是状态徽标（TK-498）：资源 / 更新 / 发布 / 负载 / 签名 / 位置提示；scope='project' 才含项目发布状态。
 */
export function TitleBar({ title, scope = 'app' }: { title?: string; scope?: StatusScope }): React.JSX.Element {
  const fullscreen = useFullscreen()
  return (
    <header className="titlebar" data-testid="titlebar" data-platform={isMac() ? 'mac' : 'other'} data-fullscreen={fullscreen ? 'true' : 'false'}>
      <img className="titlebar-icon" src={iconUrl} alt="" width={18} height={18} draggable={false} />
      <span className="titlebar-title" data-testid="titlebar-title">
        {titleBarText(title, APP_NAME)}
      </span>
      <TitleBarStatus scope={scope} />
    </header>
  )
}
