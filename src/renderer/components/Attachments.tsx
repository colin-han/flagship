import { useEffect, useState } from 'react'
import type { Attachment } from '@shared/types'

/** 点击缩略图放大预览：全屏遮罩，点击或 Esc 关闭。 */
export function ImageLightbox({ src, onClose }: { src: string; onClose(): void }): React.JSX.Element {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="lightbox" role="dialog" aria-label="图片预览" data-testid="lightbox" onClick={onClose}>
      <img src={src} alt="预览" />
    </div>
  )
}

/** 输入框上方的待发送图片：缩略图 + 编号 + ✕（同时删掉文本里的占位符）。 */
export function AttachmentStrip({
  images,
  onRemove
}: {
  images: ReadonlyArray<{ n: number; url: string }>
  onRemove(n: number): void
}): React.JSX.Element | null {
  const [preview, setPreview] = useState<string | null>(null)
  if (images.length === 0) return null
  return (
    <div className="attachment-strip" data-testid="attachment-strip">
      {images.map((img) => (
        <div key={img.n} className="attachment-thumb">
          <img src={img.url} alt={`Image #${img.n}`} onClick={() => setPreview(img.url)} />
          <span className="attachment-label">#{img.n}</span>
          <button type="button" className="attachment-remove" aria-label={`删除 Image #${img.n}`} onClick={() => onRemove(img.n)}>
            ✕
          </button>
        </div>
      ))}
      {preview ? <ImageLightbox src={preview} onClose={() => setPreview(null)} /> : null}
    </div>
  )
}

const cache = new Map<string, Promise<string>>()

/** 已发送消息里的附件缩略图：经 main 读取（只允许项目附件目录），点击放大。 */
export function SentAttachments({ attachments }: { attachments: readonly Attachment[] }): React.JSX.Element {
  return (
    <div className="event-attachments">
      {attachments.map((a) => (
        <SentThumb key={a.n} attachment={a} />
      ))}
    </div>
  )
}

export function SentThumb({ attachment }: { attachment: Attachment }): React.JSX.Element {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let live = true
    let p = cache.get(attachment.path)
    if (!p) {
      p = window.flagship.readAttachment(attachment.path)
      cache.set(attachment.path, p)
    }
    p.then((s) => live && setSrc(s)).catch(() => {
      cache.delete(attachment.path)
      if (live) setFailed(true)
    })
    return () => {
      live = false
    }
  }, [attachment.path])
  return (
    <span className="attachment-thumb sent" title={attachment.path}>
      {src ? (
        <img src={src} alt={`Image #${attachment.n}`} onClick={() => setOpen(true)} />
      ) : (
        <span className="attachment-missing">{failed ? '图片已不存在' : '…'}</span>
      )}
      <span className="attachment-label">#{attachment.n}</span>
      {open && src ? <ImageLightbox src={src} onClose={() => setOpen(false)} /> : null}
    </span>
  )
}

/** 正文里的附件图片（agent 附图，TK-225）：经 main 读取项目附件目录内的图片，宽度自适应，点击放大；读取失败显示“图片不可用”。 */
export function InlineImage({ path, alt }: { path: string; alt: string }): React.JSX.Element {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let live = true
    let p = cache.get(path)
    if (!p) {
      p = window.flagship.readAttachment(path)
      cache.set(path, p)
    }
    p.then((s) => live && setSrc(s)).catch(() => {
      cache.delete(path)
      if (live) setFailed(true)
    })
    return () => {
      live = false
    }
  }, [path])
  if (failed) return <span className="md-dead-link" data-testid="image-unavailable">{`图片不可用：${path}`}</span>
  if (!src) return <span className="attachment-missing">…</span>
  return (
    <>
      <img className="inline-image" src={src} alt={alt} title="点击放大" onClick={() => setOpen(true)} />
      {open ? <ImageLightbox src={src} onClose={() => setOpen(false)} /> : null}
    </>
  )
}
