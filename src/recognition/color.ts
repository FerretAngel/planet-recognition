/** 用图鉴标签的同行几何定位图标，并在原帧上核对颜色和相邻背景。 */
import type { IconEvidence, LineEvidence, Point } from './types'

/** 复现 Python 对半值取偶的取整。
 * @param {number} value 待取整坐标。
 * @returns {number} 最近整数。
 */
export function roundEven(value: number): number {
  const floor = Math.floor(value)
  return value - floor === 0.5 ? floor + Math.abs(floor % 2) : Math.round(value)
}

/** 两个原图坐标之间的距离。
 * @param {Point} a 第一个点。
 * @param {Point} b 第二个点。
 * @returns {number} 欧氏距离。
 */
export function length(a: Point, b: Point): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1])
}

/** 在背景较中性的取样窗内，估算分布在图标主体上的局部浅色面积。
 * @param {Uint8Array} hsv OpenCV 的 8 位三通道 HSV 像素。
 * @param {number} width 图像宽度。
 * @param {IconEvidence['xyxy']} window 已裁切的半开区间取样窗。
 * @param {number} gap 背景带与窗口间距。
 * @param {number} band 左右背景带宽度。
 * @returns {number} 满足颜色和空间分布条件的内部像素占比，缺少证据时为零。
 */
function paleForegroundFraction(
  hsv: Uint8Array,
  width: number,
  window: IconEvidence['xyxy'],
  gap: number,
  band: number,
): number {
  const [x1, y1, x2, y2] = window
  const bands = [
    [Math.max(0, x1 - gap - band), Math.max(0, x1 - gap)],
    [Math.min(width, x2 + gap), Math.min(width, x2 + gap + band)],
  ]
  const pixels = (y2 - y1) * bands.reduce((n, [left, right]) => n + right - left, 0)
  if (!pixels) return 0

  // 用局部背景的中位数抵抗单侧徽标、阴影和边缘异常像素。
  const chroma = new Uint8Array(pixels),
    value = new Uint8Array(pixels)
  let k = 0
  for (const [left, right] of bands) {
    for (let y = y1; y < y2; y++) {
      for (let x = left; x < right; x++) {
        const i = (y * width + x) * 3
        value[k] = hsv[i + 2]
        chroma[k] = Math.round((hsv[i + 1] * value[k]) / 255)
        k++
      }
    }
  }
  chroma.sort()
  value.sort()
  const lo = Math.floor((pixels - 1) / 2),
    hi = Math.floor(pixels / 2)
  const backdropChroma = (chroma[lo] + chroma[hi]) / 2
  const backdropValue = (value[lo] + value[hi]) / 2
  if (backdropChroma >= 32) return 0

  // 排除边缘徽标，要求多个区域都可见有色主体；只在高饱和检测未成立时使用。
  const insetX = Math.floor((x2 - x1) / 6),
    insetY = Math.floor((y2 - y1) / 8)
  const left = x1 + insetX,
    right = x2 - insetX,
    top = y1 + insetY,
    bottom = y2 - insetY
  const midX = Math.ceil((left + right) / 2),
    midY = Math.ceil((top + bottom) / 2)
  let qualifying = 0,
    hits = 0
  for (const [yMin, yMax] of [
    [top, midY],
    [midY, bottom],
  ]) {
    for (const [xMin, xMax] of [
      [left, midX],
      [midX, right],
    ]) {
      let count = 0
      for (let y = yMin; y < yMax; y++) {
        for (let x = xMin; x < xMax; x++) {
          const i = (y * width + x) * 3,
            v = hsv[i + 2]
          if (v > 36 && v < backdropValue - 16 && Math.round((hsv[i + 1] * v) / 255) >= backdropChroma + 12)
            count++
        }
      }
      hits += count
      if (count > 0.06 * (xMax - xMin) * (yMax - yMin)) qualifying++
    }
  }
  return qualifying >= 2 ? hits / ((right - left) * (bottom - top)) : 0
}

/** 在原始 HSV 像素中估计每个名称对应的图标状态。
 * @param {LineEvidence[]} rows 已完成标题排除的行，颜色证据将写回。
 * @param {Uint8Array} hsv OpenCV 8 位 H、S、V 顺序的三通道矩阵。
 * @param {number} width 帧宽度。
 * @param {number} height 帧高度。
 * @returns {void} 已写回图标证据。
 */
export function attachColors(rows: LineEvidence[], hsv: Uint8Array, width: number, height: number): void {
  const labels = rows
    .map((row, index) => {
      const [a, b, c, d] = row.polygon
      const center = row.polygon.reduce((sum, p) => [sum[0] + p[0] / 4, sum[1] + p[1] / 4], [0, 0])
      return {
        index,
        x: center[0],
        y: center[1],
        h: Math.max(1, (length(a, d) + length(b, c)) / 2),
        target: row.match === 'exact' || row.match === 'approximate',
        placeholder: /^\?+$/u.test(row.normalized),
      }
    })
    .filter((row) => row.target || row.placeholder)
  const targets = labels
    .filter((label) => label.target)
    .map((label) => {
      let pitch = Infinity
      for (const neighbor of labels) {
        const dx = Math.abs(label.x - neighbor.x)
        if (
          dx >= 4.4 * label.h &&
          dx <= 14.5 * label.h &&
          Math.abs(label.y - neighbor.y) <= 0.95 * Math.max(label.h, neighbor.h)
        ) {
          pitch = Math.min(pitch, dx)
        }
      }
      return { ...label, pitch }
    })
  const pitches = targets
    .map((label) => label.pitch)
    .filter(Number.isFinite)
    .sort((a, b) => a - b)
  const middle = Math.floor(pitches.length / 2)
  const median = pitches.length % 2 ? pitches[middle] : (pitches[middle - 1] + pitches[middle]) / 2
  /** 计算裁切窗口内饱和像素占比。
   * @param {number} x1 左边界。
   * @param {number} y1 上边界。
   * @param {number} x2 右侧开区间边界。
   * @param {number} y2 底部开区间边界。
   * @returns {number | null} 占比，空窗返回空值。
   */
  function fraction(x1: number, y1: number, x2: number, y2: number): number | null {
    const left = Math.max(0, x1),
      right = Math.min(width, x2)
    if (right <= left || y2 <= y1) return null
    let count = 0
    for (let y = y1; y < y2; y++) {
      let offset = (y * width + left) * 3
      for (let x = left; x < right; x++, offset += 3)
        if (hsv[offset + 1] >= 56 && hsv[offset + 2] >= 36) count++
    }
    return count / ((right - left) * (y2 - y1))
  }
  for (const label of targets) {
    const spacingSource = Number.isFinite(label.pitch) ? 'row' : pitches.length ? 'frame' : 'text_height'
    const pitch = Math.min(
      spacingSource === 'row' ? label.pitch : spacingSource === 'frame' ? median : 7.8 * label.h,
      0.34 * width,
      0.54 * height,
    )
    const centerY = label.y - 0.52 * pitch
    const left = roundEven(label.x - 0.23 * pitch),
      right = roundEven(label.x + 0.23 * pitch)
    const top = roundEven(centerY - 0.22 * pitch),
      bottom = roundEven(centerY + 0.22 * pitch)
    const x1 = Math.min(width, Math.max(0, left)),
      x2 = Math.min(width, Math.max(0, right))
    const y1 = Math.min(height, Math.max(0, top)),
      y2 = Math.min(height, Math.max(0, bottom))
    const coverage = ((x2 - x1) * (y2 - y1)) / Math.max(1, (right - left) * (bottom - top))
    const band = Math.max(1, roundEven(0.12 * pitch)),
      gap = Math.max(1, roundEven(0.055 * pitch))
    const core = fraction(x1, y1, x2, y2)
    const bands = [
      fraction(x1 - gap - band, y1, x1 - gap, y2),
      fraction(x2 + gap, y1, x2 + gap + band, y2),
    ].filter((v): v is number => v !== null)
    const background = bands.length ? Math.min(...bands) : 0
    let status: IconEvidence['status'] = 'uncertain'
    let reason: IconEvidence['reason'] = null
    let paleFraction: number | undefined
    if (coverage < 0.9 || core === null) reason = 'clipped_region'
    else if (background >= 0.055 && core - background < 0.08) reason = 'color_matches_background'
    else if (core >= 0.055) status = 'colored'
    else {
      paleFraction = paleForegroundFraction(hsv, width, [x1, y1, x2, y2], gap, band)
      if (paleFraction >= 0.06) {
        status = 'colored'
        reason = 'localized_chroma'
      } else if (core <= 0.025) status = 'low_saturation'
      else reason = 'borderline_saturation'
    }
    rows[label.index].icon = {
      status,
      reason,
      xyxy: [x1, y1, x2, y2],
      coverage: +coverage.toFixed(5),
      saturatedFraction: core === null ? null : +core.toFixed(6),
      backgroundFraction: +background.toFixed(6),
      ...(paleFraction === undefined ? {} : { paleFraction: +paleFraction.toFixed(6) }),
      spacing: +pitch.toFixed(2),
      spacingSource,
      labelHeight: +label.h.toFixed(2),
    }
  }
}
