/** 在小型公共词库上验证真实 OCR 名称匹配和分组进度的几何判断。 */
import { expect, test } from 'vitest'
import { createMatcher } from '../../src/recognition/matching'

const match = createMatcher({
  sha: 'test',
  items: [
    { id: 4, name: '竹子' },
    { id: 2, name: '竹子' },
    { id: 3, name: '辣椒' },
    { id: 5, name: '龙舌兰丛' },
  ].map((item) => ({ ...item, category: 'plants', subcategory: '', icon: '' })),
  categories: [{ key: 'plants', name: '植物' }],
  groupTotals: { 辣椒: [5] },
})

/** 创建与识别器输出结构一致的矩形文字框。
 * @param {string} text 模拟识别文本。
 * @param {number} [left] 文字框的横坐标。
 * @returns {object} 带有置信度和四个角点的识别行。
 */
function line(text: string, left = 0): import('../../src/recognition/types').OcrLine {
  return {
    text,
    confidence: 0.99,
    detectionConfidence: 0.9,
    polygon: [
      [left, 0],
      [left + 20, 0],
      [left + 20, 10],
      [left, 10],
    ],
  }
}

test.each([
  ['竹 子', 'exact', [2, 4]],
  ['龙舌兰从', 'approximate', [5]],
  ['植物', 'ignored', []],
  ['小麦２／５', 'ignored', []],
] as const)('matches %s against the catalog', (text, expected, ids) => {
  expect(match([line(text)])[0]).toMatchObject({ match: expected, candidateIds: ids })
})

test('only suppresses a matching group title when its count is next to it', () => {
  expect(match([line('辣椒'), line('２／５', 23)])[0].ignoredReason).toBe('group_title_next_to_count')
  expect(match([line('辣椒'), line('２／５', 70)])[0].candidateIds).toEqual([3])
})
