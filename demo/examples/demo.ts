/** 中性示例剧本：虚构的 demo 项目。用来示范剧本格式，也是自动测试的输入。真实剧本不能放进仓库（见 docs/demo-player.md）。 */
import type { FormQuestion } from '@flagship/board-core'
import type { ProjectConfig } from '@shared/types'
import type { DemoChange, DemoScript } from '../src/types'

const project: ProjectConfig = {
  slug: 'demo',
  name: 'demo',
  repoPath: '/repo',
  mainBranch: 'develop',
  goal: '给待办清单加上搜索',
  worktreeRoot: '~/.flagship/worktrees/demo',
  sessions: [
    { role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'claude-official' },
    { role: 'architect', model: 'opus', cwd: 'worktree', modelProvider: 'claude-official', workerId: 0, displayName: 'Architect' },
    { role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official', kind: 'worker', tier: 'M', workerId: 1, displayName: 'W-M-1' },
    { role: 'reviewer', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' }
  ]
}

const questions: FormQuestion[] = [
  { id: 'scope', prompt: '搜索哪些内容？', type: 'multi', options: ['标题', '备注', '标签'], recommended: [0, 1] },
  { id: 'match', prompt: '怎么匹配？', type: 'single', options: ['包含即可', '模糊匹配'], recommended: [0] }
]

const allIdle: DemoChange[] = project.sessions.map((s) => ({ op: 'session', role: s.role, set: { status: 'idle' } }))

const script: DemoScript = {
  title: 'Flagship 演示示例',
  startAt: '2026-01-05T09:00:00+08:00',
  prefs: { 'flagship.sidebar.groups.demo': JSON.stringify({ worker: false, infra: false }) },
  attachments: { 'sketch.svg': `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><rect width="320" height="80" fill="#eee"/><text x="160" y="46" text-anchor="middle" font-size="18">示意图</text></svg>')}` },
  acts: [
    {
      title: '从一句话到任务',
      steps: [
        {
          title: '选一个仓库',
          narration: '新建项目只需要一个 **git 仓库**。',
          beats: [{ changes: [{ op: 'setup', set: { repo: '/repo' } }], ui: { view: 'setup-pick' }, highlight: '[data-testid="setup-repo-input"]' }]
        },
        {
          title: '说出想做什么',
          narration: '用平常的话告诉助手，右侧的预览会**跟着更新**。',
          beats: [
            { ui: { view: 'setup' }, changes: [{ op: 'say', role: 'assistant', text: '我看过仓库了，这是一个待办清单。你想做什么？' }, { op: 'draft', set: { settings: { name: 'demo' } } }] },
            { typing: { into: 'setup', text: '给清单加上搜索，合并到 develop' }, highlight: '.setup-input' },
            {
              at: '2026-01-05T09:01:00+08:00',
              changes: [
                { op: 'say', role: 'user', text: '给清单加上搜索，合并到 develop' },
                { op: 'say', role: 'assistant', text: '好的，已填好右侧预览：\n\n- 主工作分支 `develop`\n- 一个待确认的讨论' },
                { op: 'draft', set: { settings: { mainBranch: 'develop', goal: project.goal }, requirement: '在清单顶部加搜索框。', discussions: [{ key: 'd1', title: '搜索范围', body: '搜索哪些内容？' }] } }
              ],
              highlight: '[data-testid="setup-preview"]'
            }
          ]
        },
        {
          title: '项目建好',
          narration: '一队会话启动，每个角色各司其职。',
          beats: [
            {
              at: '2026-01-05T09:02:00+08:00',
              ui: { view: 'project' },
              changes: [
                { op: 'project', project },
                { op: 'discussion', id: 'D-1', set: { title: '需求：给待办清单加上搜索', createdBy: 'user', status: 'settled', topic: '在清单顶部加搜索框。\n\n## 结论\n\n按初稿开始。' } },
                ...project.sessions.map((s): DemoChange => ({ op: 'session', role: s.role, set: { status: 'starting' } }))
              ],
              highlight: '[data-testid="sidebar"]'
            },
            { changes: allIdle, highlight: '[data-testid="sidebar"]' }
          ]
        },
        {
          title: '回答问题',
          narration: '需要你决定的事会变成一张**可以点选的表单**。',
          beats: [
            {
              at: '2026-01-05T09:05:00+08:00',
              ui: { detail: 'D-2' },
              changes: [
                { op: 'discussion', id: 'D-2', set: { title: '搜索范围', status: 'needs-user', topic: '要先确定搜索的范围。\n\n![搜索框的位置](attachments/sketch.svg)\n\n```mermaid\nflowchart LR\n  输入 --> 匹配 --> 结果\n```' } },
                { op: 'reply', id: 'D-2', author: 'architect', body: '请选择：', questions },
                { op: 'event', event: { actor: 'architect', kind: 'question_to_user', ref: 'D-2', text: '搜索范围' } }
              ],
              highlight: '[data-testid="discussion-form"]'
            },
            {
              at: '2026-01-05T09:06:00+08:00',
              changes: [{ op: 'reply', id: 'D-2', author: 'user', body: '标签以后再说', answers: { scope: { picked: [0, 1], text: '' }, match: { picked: [0], text: '' } }, status: 'answered' }],
              highlight: '[data-entry-index="1"]'
            }
          ]
        },
        {
          title: '在主入口追加一句',
          narration: '想到什么就在主入口说，**不用等**。',
          beats: [
            { ui: { detail: null }, typing: { into: 'composer', text: '搜索框要支持快捷键' }, highlight: '.composer' },
            {
              at: '2026-01-05T09:07:00+08:00',
              changes: [
                { op: 'event', event: { actor: 'user', kind: 'user_input', text: '搜索框要支持快捷键' } },
                { op: 'task', id: 'TK-1', set: { title: '清单搜索', level: 3, status: 'in_progress', assignee: 'demo-worker-1', branch: 'task/TK-1', discussions: ['D-2'], body: '## 要做什么\n\n加搜索框与快捷键。' } },
                { op: 'session', role: 'worker-1', set: { status: 'busy' } },
                { op: 'event', event: { actor: 'flagship-app', kind: 'routed', inputSeq: -1, text: '→ demo-architect' } },
                { op: 'event', event: { actor: 'architect', kind: 'message_to_user', text: '已建任务 TK-1，W-M-1 开始做了。', inputSeq: -1 } }
              ],
              highlight: { selector: '.right-panel', block: 'nearest' }
            }
          ]
        }
      ]
    },
    {
      title: '上线以后',
      imagined: true,
      steps: [
        {
          title: '任务合并',
          narration: '预想：检查通过后自动合并。',
          beats: [{ at: '2026-01-06T10:00:00+08:00', ui: { detail: 'TK-1' }, changes: [{ op: 'task', id: 'TK-1', set: { status: 'merged', mergedAt: '2026-01-06T10:00:00+08:00' } }, { op: 'session', role: 'worker-1', set: { status: 'idle' } }] }]
        },
        {
          title: '排出路线图',
          narration: '预想：后面的工作按阶段推进。',
          beats: [
            {
              at: '2026-01-06T10:05:00+08:00',
              ui: { detail: 'roadmap' },
              changes: [
                { op: 'phase', id: 'P-1', set: { title: '搜索', status: 'active', startedAt: '2026-01-06T10:05:00+08:00', goal: '搜索可用。' } },
                { op: 'phase', id: 'P-2', set: { title: '标签', goal: '支持按标签筛选。' } },
                { op: 'task', id: 'TK-1', set: { phase: 'P-1' } }
              ],
              highlight: '[data-testid="roadmap-panel"]'
            }
          ]
        }
      ]
    }
  ]
}

export default script
