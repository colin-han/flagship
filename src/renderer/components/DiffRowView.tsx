import type { DiffRow } from '@flagship/board-core'

/** 差异的一行：新增绿底、删除红色删除线；同一行内改了几个词（mod）时只标出变化的词。 */
export function DiffRowView({ row }: { row: DiffRow }): React.JSX.Element {
  if (row.kind === 'mod' && row.parts) {
    return (
      <div className="qdiff-row">
        {row.parts.map((p, k) => (p.kind === 'same' ? <span key={k}>{p.text}</span> : p.kind === 'add' ? <ins key={k} className="qdiff-add">{p.text}</ins> : <del key={k} className="qdiff-del">{p.text}</del>))}
      </div>
    )
  }
  if (row.kind === 'add') return <div className="qdiff-row"><ins className="qdiff-add">{row.text || ' '}</ins></div>
  if (row.kind === 'del') return <div className="qdiff-row"><del className="qdiff-del">{row.text || ' '}</del></div>
  return <div className="qdiff-row">{row.text || ' '}</div>
}
