import { useState } from 'react'

export interface DrawerTab {
  id: string
  label: string
}

/** 详情抽屉顶部的分区标签栏（TK-282，D-52 q2）：抽屉较窄，用顶部标签切换分区，不做左侧导航。 */
export function DrawerTabBar({ tabs, active, onChange, testIdPrefix }: { tabs: readonly DrawerTab[]; active: string; onChange(id: string): void; testIdPrefix: string }): React.JSX.Element {
  return (
    <div className="drawer-tabs" role="tablist" data-testid={`${testIdPrefix}-tabs`}>
      {tabs.map((t) => (
        <button key={t.id} type="button" role="tab" aria-selected={t.id === active} className={`drawer-tab${t.id === active ? ' active' : ''}`} data-testid={`${testIdPrefix}-tab-${t.id}`} onClick={() => onChange(t.id)}>
          {t.label}
        </button>
      ))}
    </div>
  )
}

/** 当前分区；实体切换时由调用方用 key remount 重置到第一个分区。 */
export function useDrawerTab(tabs: readonly DrawerTab[]): [string, (id: string) => void] {
  const [active, setActive] = useState(tabs[0]?.id ?? '')
  return [active, setActive]
}

/** 生效标注（TK-282）：独立保存 = 不走底部保存栏、点按钮立即生效；重启生效 = 保存后需重启会话。 */
export function EffectTag({ kind }: { kind: 'independent' | 'restart' }): React.JSX.Element {
  return <span className={`tag ${kind === 'independent' ? 'effect-immediate' : 'effect-restart-app'}`}>{kind === 'independent' ? '独立保存' : '重启生效'}</span>
}
