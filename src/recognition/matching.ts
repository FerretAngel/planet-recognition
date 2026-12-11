/** 使用任务 Wiki 词库对每个文字框匹配，并按同帧进度数字排除分组标题。 */
import type { Catalog } from '../catalog'
import type { LineEvidence, OcrLine } from './types'

/** 规范化条目名及 OCR 名称。
 * @param {string} value 原始文本。
 * @returns {string} 移除 Unicode 空白的 NFKC 文本。
 */
function normalize(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: OCR 输入中的 U+001C 至 U+001F 分隔符也应与普通空白一起清除。
  return value.normalize('NFKC').replace(/[\p{White_Space}\u001c-\u001f]/gu, '')
}

/** 计算两个名称的标准插入、删除或替换距离。
 * @param {string[]} left 识别文字的 Unicode 码点。
 * @param {string[]} right 词库名称的 Unicode 码点。
 * @returns {number} 最少编辑次数。
 */
function distance(left: string[], right: string[]): number {
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i)
  for (let i = 0; i < left.length; i++) {
    const next = [i + 1]
    for (let j = 0; j < right.length; j++) {
      next.push(Math.min(next[j] + 1, previous[j + 1] + 1, previous[j] + Number(left[i] !== right[j])))
    }
    previous = next
  }
  return previous[right.length]
}

/** 将各套连续的十进制 Unicode 数字转换成 ASCII 数字。
 * @param {string} value 规范化后的十进制数字或进度。
 * @returns {string} 可用于十进制比较的字符串。
 */
function decimalText(value: string): string {
  return value.replace(/\p{Decimal_Number}/gu, (digit) => {
    if (digit >= '0' && digit <= '9') return digit
    const code = digit.codePointAt(0)
    if (code === undefined) return digit
    let first = code
    while (first > 0 && /\p{Decimal_Number}/u.test(String.fromCodePoint(first - 1))) first--
    return String((code - first) % 10)
  })
}

/** 构建该任务的词库索引，返回对整帧文字匹配的函数。
 * @param {Catalog} catalog 固定提交的图鉴快照。
 * @returns {(lines: OcrLine[]) => LineEvidence[]} 逐帧匹配函数。
 */
export function createMatcher(catalog: Catalog): (lines: OcrLine[]) => LineEvidence[] {
  const names = new Map<string, number[]>()
  for (const item of catalog.items) {
    const key = normalize(item.name)
    const entries = names.get(key) ?? []
    entries.push(item.id)
    names.set(key, entries)
  }
  for (const ids of names.values()) ids.sort((a, b) => a - b)
  const dictionary = [...names].map(([key, ids]) => ({ ids, letters: [...key] }))
  const controls = new Set([
    '万象收藏',
    '当前收藏值',
    '作物',
    '采摘材料',
    '环境植物',
    '水生生物',
    '陆地生物',
    '海岸生物',
    ...catalog.categories.map((row) => row.name),
  ])
  /** 匹配所有原始行，再使用相邻进度数字复核同名分组。
   * @param {OcrLine[]} lines 同一帧的所有 OCR 行。
   * @returns {LineEvidence[]} 保留证据顺序的匹配结果。
   */
  return function matchFrame(lines: OcrLine[]): LineEvidence[] {
    const result: LineEvidence[] = lines.map((line) => {
      const normalized = normalize(line.text)
      const group = Object.hasOwn(catalog.groupTotals, normalized)
      const exact = names.get(normalized)
      let ignoredReason: string | null = null
      if (
        !normalized ||
        normalized.includes('?') ||
        !/\p{L}/u.test(normalized) ||
        /\p{Nd}+(?:[.,]\p{Nd}+)?(?:[/⁄∕]\p{Nd}+|%)/u.test(normalized)
      )
        ignoredReason = 'placeholder_or_count'
      else if (controls.has(normalized) || /收集度|默认顺序/u.test(normalized) || (group && !exact))
        ignoredReason = 'control_or_group_title'
      const row: LineEvidence = {
        ...line,
        normalized,
        match: ignoredReason ? 'ignored' : 'unmatched',
        candidateIds: [],
        ignoredReason,
        distance: null,
        alsoGroupTitle: false,
        icon: null,
      }
      if (ignoredReason) return row
      if (exact)
        return { ...row, match: 'exact', candidateIds: [...exact], distance: 0, alsoGroupTitle: group }
      if (!/^[\u3400-\u9fff]{2,}$/u.test(normalized)) return row
      const letters = [...normalized]
      let best = letters.length < 6 ? 1 : 2
      for (const entry of dictionary) {
        if (entry.letters.length < 2 || Math.abs(letters.length - entry.letters.length) > best) continue
        const score = distance(letters, entry.letters)
        if (score > best) continue
        if (score < best) row.candidateIds = []
        best = score
        row.candidateIds.push(...entry.ids)
        row.match = 'approximate'
        row.distance = score
      }
      return row
    })
    const bounds = lines.map(({ polygon }) => ({
      left: Math.min(...polygon.map((p) => p[0])),
      right: Math.max(...polygon.map((p) => p[0])),
      top: Math.min(...polygon.map((p) => p[1])),
      bottom: Math.max(...polygon.map((p) => p[1])),
    }))
    for (const [index, row] of result.entries()) {
      if (!row.alsoGroupTitle) continue
      const box = bounds[index]
      const h = Math.max(1, box.bottom - box.top)
      const isHeader = result.some((candidate, k) => {
        if (index === k) return false
        const count = bounds[k]
        const ch = count.bottom - count.top
        const gap = count.left - box.right
        const overlap = Math.min(count.bottom, box.bottom) - Math.max(count.top, box.top)
        if (ch <= 0 || gap < -0.2 * h || gap > 1.6 * h || overlap < 0.5 * Math.min(h, ch)) return false
        const text = decimalText(candidate.normalized)
        const progress = /^(\d+)[/⁄∕](\d+)$/u.exec(text)
        if (progress) return +progress[1] <= +progress[2] && +progress[2] > 0
        if (!/^\d+$/u.test(text) || gap > 0.55 * h || ch > 0.9 * h) return false
        return catalog.groupTotals[row.normalized].some((total) => {
          const suffix = `7${total}`
          return (
            text.length > suffix.length &&
            text.endsWith(suffix) &&
            Number(text.slice(0, -suffix.length)) <= total
          )
        })
      })
      if (isHeader)
        Object.assign(row, {
          match: 'ignored',
          candidateIds: [],
          distance: null,
          alsoGroupTitle: false,
          ignoredReason: 'group_title_next_to_count',
        })
    }
    return result
  }
}
