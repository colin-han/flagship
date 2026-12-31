/**
 * 把页面里的 mermaid svg 导出成 PNG（TK-738）：按图的完整尺寸，带界面底色和留边。
 * 图放进 <img> 画到 canvas 时拿不到页面的样式，foreignObject 里的文字按页面排版量过宽度，
 * 所以先把页面上算出的文字样式写到副本上；用 data: 地址，canvas 才能导出。
 */
import { copyImageScale } from '@shared/copyImage'

const PADDING = 16
const TEXT_STYLES = [
  'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'word-spacing', 'text-align', 'text-anchor',
  'white-space', 'word-break', 'overflow-wrap', 'color', 'display', 'margin', 'padding', 'box-sizing', 'vertical-align'
]

function inlineTextStyles(from: SVGSVGElement, to: SVGSVGElement): void {
  const source = from.querySelectorAll('foreignObject *, text, tspan')
  const target = to.querySelectorAll('foreignObject *, text, tspan')
  source.forEach((el, i) => {
    const style = (target[i] as HTMLElement | undefined)?.style
    if (!style) return
    const computed = getComputedStyle(el)
    for (const name of TEXT_STYLES) style.setProperty(name, computed.getPropertyValue(name))
  })
}

export async function diagramPng(svg: SVGSVGElement): Promise<Uint8Array> {
  const box = svg.viewBox.baseVal
  const width = box?.width || svg.getBoundingClientRect().width
  const height = box?.height || svg.getBoundingClientRect().height
  if (!width || !height) throw new Error('读不到图的尺寸')
  const clone = svg.cloneNode(true) as SVGSVGElement
  inlineTextStyles(svg, clone)
  clone.setAttribute('width', String(width))
  clone.setAttribute('height', String(height))
  clone.style.maxWidth = 'none'
  const image = new Image()
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`
  await image.decode()
  const [w, h] = [width + PADDING * 2, height + PADDING * 2]
  const scale = copyImageScale(w, h)
  const canvas = document.createElement('canvas')
  canvas.width = Math.floor(w * scale)
  canvas.height = Math.floor(h * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建画布')
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(image, PADDING * scale, PADDING * scale, width * scale, height * scale)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('导出 PNG 失败')
  return new Uint8Array(await blob.arrayBuffer())
}
