import type { ResolvedInput } from '../usePathInput'

/** 路径输入框下方：解析结果与原文不同时显示完整路径，解析不了时显示原因。 */
export function PathHint({ input, resolved, testId }: { input: string; resolved: ResolvedInput; testId: string }): React.JSX.Element | null {
  if (resolved.error) {
    return (
      <em className="field-error" data-testid={testId}>
        {resolved.error}
      </em>
    )
  }
  if (!resolved.path || resolved.path === input) return null
  return (
    <em className="hint" data-testid={testId}>
      实际路径：<code>{resolved.path}</code>
    </em>
  )
}
