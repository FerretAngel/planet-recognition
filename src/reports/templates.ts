/** 将项目统计填入独立的 SVG 模板，并将成图编码为预览和分享共用的 PNG。 */
import QRCode from 'qrcode'
import siteLogo from '../../public/icons/icon-192.png?inline'
import type { CollectionReport } from './collection'

/** 导出图片中显示的站点标识。 */
export type ReportMark = 'qr' | 'logo'

/** 模板列表中的显示名称和按需读取的 SVG 源文件。 */
interface ReportTemplate {
  /** 弹窗选项和下载文件中的名称。 */
  name: string
  /** 加载已随应用打包的独立 SVG。 */
  load: () => Promise<string>
}

// 文件名就是弹窗中的模板名，SVG 内容仅在用户选择时加载。
const files = import.meta.glob<string>('./templates/*.svg', { query: '?raw', import: 'default' })
export const reportTemplates: ReportTemplate[] = Object.entries(files).map(([path, load]) => ({
  name: path.slice('./templates/'.length, -'.svg'.length),
  load,
}))

/** 替换模板声明的文本字段，用户输入始终作为纯文本写入。
 * @param {Element} scope 此次填充的模板区域。
 * @param {Record<string, string>} values 区域内的字段和值。
 * @param {CanvasRenderingContext2D} context 用于按模板字体测量限宽字段。
 * @returns {void} 填充匹配的文本节点。
 */
function fillText(scope: Element, values: Record<string, string>, context: CanvasRenderingContext2D): void {
  for (const node of scope.querySelectorAll('text[data-field]')) {
    const field = node.getAttribute('data-field')
    if (field === null || !Object.hasOwn(values, field)) continue
    let value = values[field]
    const limit = Number(node.getAttribute('data-max-width'))
    if (limit > 0) {
      const family = node.closest('[font-family]')?.getAttribute('font-family') ?? 'sans-serif'
      const weight = node.getAttribute('font-weight') ?? '400'
      const size = Number(node.getAttribute('font-size'))
      context.font = `${weight} ${size}px ${family}`
      // 封面名称先缩小到模板允许的字号，然后才截断过长的文字。
      const minSize = Number(node.getAttribute('data-min-font-size'))
      const measured = context.measureText(value).width
      if (minSize > 0 && minSize < size && measured > limit) {
        const fitted = Math.max(minSize, Math.floor((size * limit) / measured))
        node.setAttribute('font-size', String(fitted))
        context.font = `${weight} ${fitted}px ${family}`
      }
      if (context.measureText(value).width > limit) {
        let visible = ''
        for (const char of value) {
          if (context.measureText(`${visible}${char}…`).width > limit) break
          visible += char
        }
        value = `${visible}…`
      }
    }
    node.textContent = value
  }
}

/** 填充一组收集数量及比例，进度条的位置、颜色和满格尺寸均由模板定义。
 * @param {Element} scope 总览或一个分类区域。
 * @param {number} collected 已收集数。
 * @param {number} total 目录总数。
 * @param {CanvasRenderingContext2D} context 当前导出使用的文字量尺。
 * @returns {void} 更新文字和进度条的百分比宽度。
 */
function fillProgress(
  scope: Element,
  collected: number,
  total: number,
  context: CanvasRenderingContext2D,
): void {
  const ratio = total ? collected / total : 0
  const percent = `${(ratio * 100).toFixed(2)}%`
  const done = collected.toLocaleString()
  const all = total.toLocaleString()
  fillText(scope, { counts: `${done} / ${all}`, collected: done, total: all, percent }, context)
  for (const ring of scope.querySelectorAll('circle[data-ring]')) {
    const circumference = 2 * Math.PI * Number(ring.getAttribute('r'))
    ring.setAttribute('stroke-dasharray', `${ratio * circumference} ${circumference}`)
  }
  for (const bar of scope.querySelectorAll('[data-bar]')) bar.setAttribute('width', percent)
}

/** 根据模板引用的两个 SVG 画板，排布它们下方的资料卡和方形标识。
 * @param {Element} row 与参照画板共用水平坐标系的资料行。
 * @returns {void} 将对齐后的几何尺寸写入 SVG，供图片解码器直接使用。
 */
function layoutMetadataRow(row: Element): void {
  const doc = row.ownerDocument
  const left = doc.getElementById(row.getAttribute('data-row-start') ?? '')
  const right = doc.getElementById(row.getAttribute('data-row-end') ?? '')
  const mark = doc.getElementById(row.getAttribute('data-square') ?? '')
  const band = row.parentElement
  if (!left || !right || !mark || !band) return

  // 行的两端与上方画板对齐，卡间距和上边距都取自两个画板之间的实际空隙。
  const x = Number(left.getAttribute('x'))
  const rightX = Number(right.getAttribute('x'))
  const gap = rightX - (x + Number(left.getAttribute('width')))
  const width = rightX + Number(right.getAttribute('width')) - x
  const height = Number(band.getAttribute('height')) - gap
  row.setAttribute('x', String(x))
  row.setAttribute('y', String(gap))
  row.setAttribute('width', String(width))
  row.setAttribute('height', String(height))
  mark.setAttribute('x', String(width - height))
  mark.setAttribute('width', String(height))
  mark.setAttribute('height', String(height))

  // 空资料已经移除，剩余卡片平分标识左侧的空间。
  const cards = row.querySelectorAll(':scope > [data-meta]')
  if (!cards.length) return
  const cardWidth = (width - height) / cards.length - gap
  let nextX = 0
  for (const card of cards) {
    card.setAttribute('x', String(nextX))
    card.setAttribute('width', String(cardWidth))
    card.setAttribute('height', String(height))
    nextX += cardWidth + gap
  }
}

/** 把站点的编码数据填入模板定义的二维码图形。
 * @param {Element} code 模板中的二维码画板。
 * @param {string} siteUrl 当前站点的域名和路径。
 * @returns {void} 更新点阵与定位标坐标。
 */
function fillShareCode(code: Element, siteUrl: string): void {
  const { modules } = QRCode.create(siteUrl, { errorCorrectionLevel: 'Q' })
  const size = modules.size
  code.setAttribute('viewBox', `-4 -4 ${size + 8} ${size + 8}`)
  const rightEye = code.querySelector('[data-eye-right]')
  const bottomEye = code.querySelector('[data-eye-bottom]')
  const dots = code.querySelector('[data-modules]')
  if (!rightEye || !bottomEye || !dots) throw new Error('统计图模板缺少二维码定位标或点阵')
  rightEye.setAttribute('x', String(size - 7))
  bottomEye.setAttribute('y', String(size - 7))

  // 三个定位标由 SVG 单独绘制，其余深色模块按行连接成圆点或圆头短线。
  const runs: string[] = []
  for (let row = 0; row < size; row++) {
    let col = row < 7 || row >= size - 7 ? 7 : 0
    const end = row < 7 ? size - 7 : size
    while (col < end) {
      if (!modules.get(row, col)) {
        col++
        continue
      }
      const start = col++
      while (col < end && modules.get(row, col)) col++
      runs.push(`M${start + 0.5} ${row + 0.5}h${col - start - 1}`)
    }
  }
  dots.setAttribute('d', runs.join(''))
}

/** 按模板中的行和字段填充资料，折叠空行后将 SVG 整体栅格化。
 * @param {CollectionReport} data 打开弹窗时的项目统计快照。
 * @param {ReportTemplate} template 所选 SVG 模板。
 * @param {ReportMark} mark 图片中使用的二维码或网站 Logo。
 * @returns {Promise<Blob>} 完整 PNG 图像，无法解码或编码时拒绝。
 */
export async function renderReport(
  data: CollectionReport,
  template: ReportTemplate,
  mark: ReportMark = 'qr',
): Promise<Blob> {
  const source = await template.load()
  const svg = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement
  if (svg.localName !== 'svg') throw new Error('统计图 SVG 模板无效')
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  if (!context) throw new Error('浏览器无法生成统计图片')

  fillText(svg, { projectName: data.name, date: data.date }, context)
  const metadata = new Map(data.metadata)
  let nextMeta = 0
  let nextCategory = 0
  let collapsed = 0
  for (const band of svg.querySelectorAll('[data-band]')) {
    const kind = band.getAttribute('data-band')
    // 指定名称的槽位承载身份或来源资料，通用槽位仍按已有字段顺序填充。
    for (const slot of band.querySelectorAll('[data-meta]')) {
      const field = slot.getAttribute('data-meta')
      const [label, value] = field ? [field, metadata.get(field)] : (data.metadata[nextMeta++] ?? [])
      if (!value || !label) {
        slot.remove()
        continue
      }
      fillText(slot, { label, value }, context)
      slot
        .querySelector('[data-meta-icon]')
        ?.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', `#meta-${value}`)
    }
    if (
      (kind === 'metadata' && !band.querySelector('[data-meta], [data-site-qr], [data-site-logo]')) ||
      (kind === 'categories' && nextCategory >= data.categories.length)
    ) {
      collapsed += Number(band.getAttribute('height'))
      band.remove()
      continue
    }
    band.setAttribute('y', String(Number(band.getAttribute('y')) - collapsed))
    if (kind === 'summary') fillProgress(band, data.collected, data.total, context)
    for (const slot of band.querySelectorAll('[data-category]')) {
      const group = data.categories[nextCategory++]
      if (!group) {
        slot.remove()
        continue
      }
      fillText(slot, { name: group.name }, context)
      fillProgress(slot, group.collected, group.total, context)
      slot
        .querySelector('[data-icon]')
        ?.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', `#icon-${group.key}`)
    }
  }

  for (const row of svg.querySelectorAll('[data-row-start]')) layoutMetadataRow(row)

  // 模板决定标识的位置与配色，切换内容时保持同一套版式。
  const code = svg.querySelector('[data-site-qr]')
  const logo = svg.querySelector('[data-site-logo]')
  if (mark === 'qr') {
    logo?.remove()
    if (code) fillShareCode(code, window.location.origin + window.location.pathname)
  } else {
    code?.remove()
    logo?.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', siteLogo)
  }

  canvas.width = Number(svg.getAttribute('width'))
  canvas.height = Number(svg.getAttribute('height')) - collapsed
  svg.setAttribute('height', String(canvas.height))
  svg.setAttribute('viewBox', `0 0 ${canvas.width} ${canvas.height}`)
  const url = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml;charset=utf-8' }),
  )
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    context.drawImage(image, 0, 0)
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG 编码失败'))), 'image/png'),
    )
  } finally {
    URL.revokeObjectURL(url)
  }
}
