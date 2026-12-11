/** 验证资料输入与统计快照的边界，确保模板切换不会改变收集口径。 */
import { expect, test } from 'vitest'
import type { Catalog } from '../../src/catalog'
import { pastedIdentifier, validateProfile } from '../../src/projects/profile'
import { buildReport } from '../../src/reports/collection'

test('只接受目标字段的完整标识并保留前导零', () => {
  expect(pastedIdentifier('uid', ' UID：012345678\n')).toBe('012345678')
  for (const code of ['AB2H7X9Q', 'ABCDEFGH', '00000000']) {
    expect(pastedIdentifier('starCode', `星空码：${code}`)).toBe(code)
    expect(pastedIdentifier('uid', code)).toBeUndefined()
  }
  for (const invalid of ['', '123456789', 'AB-CD123', 'abcde123', '分享 AB123456', 'CN-AbcdEFGH12345678']) {
    expect(pastedIdentifier('starCode', invalid)).toBeUndefined()
  }
  expect(pastedIdentifier('uid', 'UID：1234567890')).toBeUndefined()
  expect(() => validateProfile({ name: '项目', uid: '123' })).toThrow('9 位')
  expect(() => validateProfile({ name: '项目', galaxy: '禾夏', flower: '帝王花' })).toThrow('花种')
})

test('图鉴统计按项目快照计数，空资料自动略过', () => {
  const catalog: Catalog = {
    sha: '',
    groupTotals: {},
    categories: [
      { key: 'plants', name: '植物' },
      { key: 'materials', name: '杂物' },
    ],
    items: [
      { id: 1, name: '竹子', category: 'plants', subcategory: '树木', icon: 'plant.png' },
      { id: 2, name: '竹子', category: 'materials', subcategory: '木材', icon: 'wood.png' },
    ],
  }
  const report = buildReport({ name: '星图', flower: '雏菊' }, catalog, new Set([2, 88]))
  expect(report.metadata).toEqual([['初始花种', '雏菊']])
  expect([report.collected, report.total]).toEqual([1, 2])
  expect(report.categories.map((c) => [c.collected, c.total])).toEqual([
    [0, 1],
    [1, 1],
  ])
})
