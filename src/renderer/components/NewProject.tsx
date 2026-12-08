import { useState } from 'react'
import { NewProjectForm } from './NewProjectForm'
import { SetupAssistant } from './SetupAssistant'

/**
 * 「＋ 新项目」入口（D-96 / TK-472）：默认打开建项目助手；随时可切到手动表单（高级），已选的仓库一并带过去。
 */
export function NewProject(): React.JSX.Element {
  const [mode, setMode] = useState<'assistant' | 'manual'>('assistant')
  const [repoPath, setRepoPath] = useState('')
  if (mode === 'manual')
    return (
      <NewProjectForm
        initialRepoPath={repoPath}
        onUseAssistant={(p) => {
          setRepoPath(p)
          setMode('assistant')
        }}
      />
    )
  return (
    <SetupAssistant
      initialRepoPath={repoPath}
      onManual={(p) => {
        setRepoPath(p)
        setMode('manual')
      }}
    />
  )
}
