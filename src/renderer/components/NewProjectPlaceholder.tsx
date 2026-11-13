import { useStore } from '../store'

/** 占位：Task 14 用新项目表单替换本组件。 */
export function NewProjectPlaceholder(): React.JSX.Element {
  const closeNewProject = useStore((s) => s.closeNewProject)
  return (
    <div className="empty-state">
      <h2>新项目</h2>
      <p>新项目表单将在后续任务中提供。</p>
      <button type="button" className="btn" onClick={closeNewProject}>
        返回
      </button>
    </div>
  )
}
