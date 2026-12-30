import { copyableBody } from '@flagship/board-core'
import type { Discussion } from '@shared/types'
import { codeLanguageOf } from '../codeLanguage'
import type { TopicVersions } from '../useTopicVersions'
import { BaselineSelect } from './BaselineSelect'
import { CodeView } from './CodeView'
import { CopyButton } from './CopyButton'
import { TopicFrame, topicPageText, useTextTopic, useTopicInfo } from './HtmlTopic'

/** 主题标题行上的对比基准选择框：选了某项且两版之间没有行标记可用时，打开并排对比。 */
export function TopicBaselineSelect({ d, topic }: { d: Discussion; topic: TopicVersions }): React.JSX.Element | null {
  if ((d.questionVersion ?? 1) <= 1) return null
  return (
    <BaselineSelect
      revisions={topic.revisions}
      baseline={topic.baseline}
      open={topic.menuOpen}
      onOpenChange={topic.setMenuOpen}
      onSelect={(v) => {
        topic.setBaseline(v)
        topic.setViewing(null)
        topic.setComparing(v !== 'none')
      }}
      onView={topic.setViewing}
      loading={topic.loading}
      currentSource={d.topicSource}
    />
  )
}

/** 查看旧版本时的提示条。 */
export function OldVersionBanner({ version, onBack }: { version: number; onBack(): void }): React.JSX.Element {
  return (
    <div className="old-version-banner" data-testid="old-version-banner" role="status">
      <span>正在查看旧版本 v{version}，不是当前内容</span>
      <button type="button" className="btn small" data-testid="back-to-current" onClick={onBack}>
        返回当前版本
      </button>
    </div>
  )
}

/** 主题某一版的全文与它的复制按钮内容：按那一版自己的格式显示。currentMd = 当前 md 主题的正文。 */
export function TopicVersionBody({ d, topic, version, currentMd, testid }: { d: Discussion; topic: TopicVersions; version: number; currentMd?: string; testid?: string }): React.JSX.Element {
  const format = topic.formatOf(version)
  const current = d.questionVersion ?? 1
  const info = useTopicInfo(d, version === current ? undefined : version, format === 'html')
  const text = useTextTopic(d, version === current ? undefined : version, format === 'text')
  if (format === 'html') return info ? <TopicFrame info={info} title={`${d.id} 主题 v${version}`} testid={testid ?? 'topic-compare-frame'} /> : <div className="hint">加载中…</div>
  if (format === 'text') {
    if (text === undefined) return <div className="hint">加载中…</div>
    return text === null ? <div className="empty-hint">该版本的内容读不到。</div> : <CodeView text={text} testid={testid ?? 'text-topic-version-code'} language={codeLanguageOf(d.repoPath ?? '', text)} />
  }
  const md = version === current ? currentMd : topic.history.find((h) => h.version === version)?.question
  return md === undefined ? <div className="hint">加载中…</div> : <pre className="topic-compare-md">{copyableBody(md)}</pre>
}

/** 某一版主题的复制按钮（TK-569：复制当前显示的版本）。 */
export function TopicVersionCopy({ d, topic, version, currentMd, label }: { d: Discussion; topic: TopicVersions; version: number; currentMd?: string; label: string }): React.JSX.Element | null {
  const format = topic.formatOf(version)
  const current = d.questionVersion ?? 1
  const text = useTextTopic(d, version === current ? undefined : version, format === 'text')
  if (format === 'html') return <CopyButton text={() => topicPageText(d.id, version === current ? undefined : version)} label={label} className="copy-head" />
  const content = format === 'text' ? text : version === current ? currentMd : topic.history.find((h) => h.version === version)?.question
  return typeof content === 'string' && content !== '' ? <CopyButton text={format === 'md' ? copyableBody(content) : content} label={label} className="copy-head" /> : null
}

/** 所选基准与当前版本左右并排（html / 旧 text 主题，或两版格式不同时）。 */
export function TopicCompare({ d, topic, currentMd }: { d: Discussion; topic: TopicVersions; currentMd?: string }): React.JSX.Element | null {
  const current = d.questionVersion ?? 1
  if (!topic.comparing || topic.baseline === null) return null
  // 两版都是 md 时讨论正文里已有行级对比；其余（html、旧的 text）左右并排
  if (topic.formatOf(current) === 'md' && topic.formatOf(topic.baseline) === 'md') return null
  return (
    <div className="topic-history" data-testid="topic-history">
      <div className="qhistory-head">
        <strong>主题版本对比</strong>
        <button type="button" className="link-btn" data-testid="topic-history-close" onClick={() => topic.setComparing(false)}>
          关闭
        </button>
      </div>
      <div className="topic-compare" data-testid="topic-compare">
        {[topic.baseline, current].map((version) => (
          <div key={version} className="topic-compare-side">
            <div className="qdiff-legend">
              v{version}
              {version === current ? '（当前）' : '（对比基准）'}
              <TopicVersionCopy d={d} topic={topic} version={version} currentMd={currentMd} label={`复制 v${version}`} />
            </div>
            <TopicVersionBody d={d} topic={topic} version={version} currentMd={currentMd} />
          </div>
        ))}
      </div>
    </div>
  )
}
