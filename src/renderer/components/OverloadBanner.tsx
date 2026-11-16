import { useStore } from '../store'
import { overloadText, topLine } from '../loadLogic'

/** 系统负载持续过高时的顶部提示：列出 CPU 占用最高的进程，帮助判断测试超时是不是机器太忙。 */
export function OverloadBanner(): React.JSX.Element | null {
  const info = useStore((s) => s.systemLoad)
  if (!info) return null
  return (
    <div className="overload-banner" role="status" data-testid="overload-banner">
      <strong>{overloadText(info)}</strong>
      {info.top.length > 0 ? (
        <ul>
          {info.top.map((t) => (
            <li key={t.pid} className="mono">
              {topLine(t)}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
