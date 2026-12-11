/** 在 Chromium 的真实 IndexedDB 中验证项目隔离、素材累积、人工优先、空间与 Wiki 手账交换。 */
import { assert } from 'vitest'
import type { Catalog } from '../../src/catalog'
import type { AssetMeta, ProjectSummary } from '../../src/projects/types'
import type { TaskSettings } from '../../src/tasks/settings'
import { localUrl, serve, test } from '../browser-fixtures.ts'

/** 同一页面中跨配额测试阶段共享的项目和素材。 */
declare const window: Window & {
  test: {
    api: typeof import('../../src/projects/index')
    catalog: Catalog
    first: ProjectSummary
    second: ProjectSummary
    file: File
    settings: TaskSettings
    meta: AssetMeta
  }
}

test('项目写入可回滚，备份往返保留收集进度并隔离项目', async ({ browser }) => {
  const server = await serve({
    plugins: [
      {
        name: 'project-store-check',
        configureServer(app) {
          app.middlewares.use('/__project-check', (_request, response) => {
            response.setHeader('Content-Type', 'text/html')
            response.end('<input type="file">')
          })
        },
      },
    ],
  })
  const page = await browser.newPage()
  const url = localUrl(server)
  await page.goto(`${url}__project-check`)
  await page.locator('input').setInputFiles({
    name: 'quota.mp4',
    mimeType: 'video/mp4',
    buffer: Buffer.alloc(8 * 1024 ** 2),
  })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Storage.overrideQuotaForOrigin', { origin: new URL(url).origin, quotaSize: 4 * 1024 ** 2 })
  const rolledBack = await page.evaluate(async () => {
    const api = await import('/src/projects/index.ts')
    const sha = 'ad'.repeat(20)
    const categories = (
      ['plants', 'creatures', 'materials', 'cooking', 'furniture', 'appearance'] as const
    ).map((key, i) => ({ key, name: ['植物', '生物', '杂物', '菜肴', '家具', '服饰'][i] }))
    // 专题 ID 和物品 ID 故意不同，检查种植、菜谱及直接使用物品 ID 的分类。
    const keys: [string, string][] = [
      ['flowers', '51'],
      ['creatures', '2'],
      ['codex', '3'],
      ['cooking', '41'],
      ['furniture', '5'],
      ['appearance', '6'],
    ]
    const catalog = {
      sha,
      dataVersion: 'sample-r1',
      categories,
      items: categories.map(({ key }, i) => ({
        id: i + 1,
        name: `样本${i}`,
        category: key,
        journalKey: keys[i],
        subcategory: '测试类型',
        icon: `catalog/${sha}/icons/${i + 1}.png`,
      })),
      groupTotals: {},
    }
    const first = await api.createProject(catalog)
    const second = await api.createProject(catalog)
    const file = document.querySelector<HTMLInputElement>('input')?.files?.[0]
    if (!file) throw new Error('文件输入框缺少测试素材')
    const settings = { workers: 1, high: 0.8, low: 0.5 }
    const meta = { width: 1152, height: 648, duration: 76.6 }
    window.test = { api, catalog, first, second, file, settings, meta }
    try {
      await api.addAsset(first.id, file, 'video', meta, settings, 'OCR')
    } catch (reason) {
      const restored = await api.loadProject(first.id)
      return (
        /空间不足/.test(String(reason)) && !restored.assets.length && restored.summary.bytes.originals === 0
      )
    }
    return false
  })
  assert(rolledBack)
  await cdp.send('Storage.overrideQuotaForOrigin', {
    origin: new URL(url).origin,
    quotaSize: 300 * 1024 ** 2,
  })
  const output = await page.evaluate(async () => {
    const { api, catalog, first, second, file, settings, meta } = window.test
    const check = (test: unknown, description: string) => {
      if (!test) throw new Error(description)
    }
    const rejects = async (fn: () => Promise<unknown>) => {
      try {
        await fn()
        return false
      } catch {
        return true
      }
    }
    check(/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(first.name), '默认名称与创建时间不符')
    await Promise.all([
      api.renameProject(first.id, '本周图鉴'),
      api.setCollected(first.id, 5, true),
      api.setCollected(first.id, 6, true),
    ])
    check(await rejects(() => api.setCollected(first.id, 999, true)), '接受了目录以外的 ID')
    const screen = new OffscreenCanvas(4, 4)
    const context = screen.getContext('2d')
    if (!context) throw new Error('无法取得测试画布的 2D 上下文')
    context.fillRect(0, 0, 4, 4)
    const shot = new File([await screen.convertToBlob({ type: 'image/png' })], '补录.png', {
      type: 'image/png',
    })
    const movie = await api.addAsset(first.id, file, 'video', meta, settings, 'OCR')
    const image = await api.addAsset(
      first.id,
      shot,
      'image',
      { width: 4, height: 4, duration: 0 },
      settings,
      'OCR',
    )
    check(/^[0-9a-f]{64}$/.test(image.sha256), '没有原件校验值')
    const { dataRequest } = await import('/src/tasks/background.ts')
    await dataRequest({ op: 'control', id: first.id, action: 'start', assetIds: [movie.id, image.id] })
    const claim = await Promise.allSettled(
      ['attemptA', 'attemptB'].map((lease) =>
        api.saveAssetProgress(first.id, movie.id, 'running', 0, [], undefined, true, lease),
      ),
    )
    const accepted = claim.flatMap((r, i) => (r.status === 'fulfilled' ? [i] : []))
    check(accepted.length === 1, '队列跨页重复领取')
    const lease = ['attemptA', 'attemptB'][accepted[0]]
    const line: import('../../src/recognition/types').LineEvidence = {
      text: '样本0',
      normalized: '样本0',
      confidence: 0.99,
      detectionConfidence: 0.9,
      match: 'exact',
      distance: 0,
      candidateIds: [1],
      ignoredReason: null,
      alsoGroupTitle: false,
      polygon: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
      icon: {
        xyxy: [0, 0, 1, 1],
        status: 'colored',
        reason: null,
        coverage: 1,
        saturatedFraction: 0.8,
        backgroundFraction: 0,
        spacing: 2,
        spacingSource: 'row',
        labelHeight: 1,
      },
    }
    const one = { index: 0, timestampUs: 0, lines: [line] }
    await api.saveAssetProgress(first.id, movie.id, 'running', 5, [one], undefined, false, lease)
    const firstResult = await api.loadProject(first.id)
    check(firstResult.summary.collectedCount === 3, '自动结果未与手动家具、服饰汇总')
    await Promise.all([
      api.setCollected(first.id, 1, false),
      api.saveAssetProgress(
        first.id,
        movie.id,
        'stopped',
        10,
        [one, { ...one, index: 1, timestampUs: 40000 }],
        undefined,
        false,
        lease,
      ),
    ])
    await api.saveAssetProgress(first.id, image.id, 'finished', 6, [one])
    const all = await api.loadProject(first.id)
    check(
      all.summary.name === '本周图鉴' && all.summary.assetCount === 2 && all.summary.collectedCount === 2,
      '并发操作覆盖其他修改',
    )
    check(
      all.assets.find((a) => a.id === movie.id)?.frames.length === 2 &&
        all.assets.find((a) => a.id === image.id)?.frames[0].index === 0,
      '来源索引或帧幂等错误',
    )
    check(all.overrides[1] === false && all.summary.collectedCount === 2, '新素材覆盖了人工取消')
    check((await api.loadProject(second.id)).summary.collectedCount === 0, '项目间污染')
    const bytes = all.summary.bytes
    check(
      bytes.originals === file.size + shot.size &&
        bytes.total === bytes.originals + bytes.evidence + bytes.metadata + bytes.automatic + bytes.manual,
      '项目空间错误',
    )
    const blob = await api.exportProject(first.id)
    const exported = JSON.parse(await blob.text())
    check(
      exported.version === 4 &&
        exported.dataVersion === 'sample-r1' &&
        exported.collected.furniture[0] === '5' &&
        exported.collected.appearance[0] === '6' &&
        !exported.collected.flowers &&
        !exported.assets,
      '导出未应用人工覆盖或格式错误',
    )
    const wish = { id: '1', kind: 'titles', name: '称号', sub: '标题', href: '/titles/#item-1', icon: 'icon' }
    const source = {
      version: 3,
      dataVersion: 'older',
      collected: { codex: ['1'], cooking: ['41'], codes: ['gift'], appearance: ['999'] },
      wishlist: [wish],
      craftBag: { 12: 3 },
    }
    const upload = (body: unknown) => new Blob([JSON.stringify(body)])
    const file3 = upload(source)
    const preview = await api.previewImport(first.id, file3)
    check(
      preview.added === 2 && preview.removed === 2 && preview.total === 2 && preview.version === 3,
      '导入预览差异不正确',
    )
    await api.renameProject(first.id, '本周图鉴')
    check(await rejects(() => api.importProject(first.id, file3, preview.revision)), '旧预览覆盖新修改')
    const applied = await api.importProject(
      first.id,
      file3,
      (await api.previewImport(first.id, file3)).revision,
    )
    check(
      applied.id === first.id &&
        applied.assetCount === 2 &&
        applied.bytes.evidence === bytes.evidence &&
        applied.bytes.originals === bytes.originals,
      '导入影响了素材',
    )
    const migrated = JSON.parse(await (await api.exportProject(first.id)).text())
    check(
      migrated.version === 4 &&
        migrated.collected.flowers[0] === '51' &&
        migrated.collected.cooking[0] === '41' &&
        migrated.collected.appearance[0] === '999' &&
        migrated.collected.codes[0] === 'gift' &&
        migrated.wishlist[0].href === wish.href &&
        migrated.craftBag['12'] === 3 &&
        !Object.keys(migrated.creatureStars).length,
      'v3 升级或透传出错',
    )
    const v4 = upload({ ...migrated, creatureStars: { 2: 3 } })
    const other = await api.importProject(second.id, v4, (await api.previewImport(second.id, v4)).revision)
    check(other.assetCount === 0 && other.collectedCount === 2, '第二项目导入不正确')
    await api.setCollected(second.id, 1, false)
    const edited = JSON.parse(await (await api.exportProject(second.id)).text())
    check(
      !edited.collected.flowers.length && !edited.collected.codex.length && edited.creatureStars['2'] === 3,
      '取消收集后别名或星级出错',
    )
    for (const invalid of [
      { ...migrated, version: 5 },
      { ...migrated, craftBag: { 1: -1 } },
      { ...migrated, collected: { codex: ['1', '1'] } },
    ]) {
      check(await rejects(() => api.previewImport(first.id, upload(invalid))), '接受了无效手账')
    }
    check((await api.loadProject(first.id)).summary.collectedCount === 2, '其他项目的修改影响了原项目')
    check(
      await rejects(() =>
        api.relinkAsset(first.id, image.id, new File([new Uint8Array(shot.size)], shot.name)),
      ),
      '接受了错误原件',
    )
    const restored = await api.relinkAsset(first.id, image.id, shot)
    check(restored.bytes.originals === bytes.originals, '重新关联原件占用错误')
    await api.resetAsset(first.id, movie.id)
    check(
      await rejects(() =>
        api.saveAssetProgress(first.id, movie.id, 'finished', 10, [one], undefined, false, lease),
      ),
      '上一轮的迟到回包写入了重试任务',
    )
    check(
      await rejects(() => api.saveAssetProgress(first.id, movie.id, 'finished', 10, [{ ...one, index: 2 }])),
      '接受了漏帧的完成状态',
    )
    const reset = await api.loadProject(first.id)
    check(
      reset.assets.find((a) => a.id === movie.id)?.frames.length === 0 &&
        reset.summary.collectedCount === 2 &&
        reset.assets.find((a) => a.id === image.id)?.frames.length === 1,
      '无效增量写入未回滚或影响其他素材',
    )
    check((await api.listProjects()).length === 2, '导入意外创建了项目')
    const cleared = await api.cleanProjectData(first.id, { kind: 'evidence' }, reset.summary.revision)
    check(
      !cleared.bytes.evidence && cleared.bytes.automatic && cleared.collectedCount === 2,
      '证据清理影响收集结果',
    )
    const manual = await api.cleanProjectData(first.id, { kind: 'manual' }, cleared.revision)
    check(!manual.bytes.manual && manual.collectedCount === 1, '清理手动标记未恢复自动结果')
    const original = await api.cleanProjectData(
      first.id,
      { kind: 'original', assetId: image.id },
      manual.revision,
    )
    check(original.bytes.originals === file.size, '原件清理影响其他素材')
    const automatic = await api.cleanProjectData(first.id, { kind: 'automatic' }, original.revision)
    check(!automatic.collectedCount && !automatic.bytes.automatic, '自动结果清理失败')
    await api.deleteProject(first.id)
    check(
      (await api.listProjects()).length === 1 &&
        (await api.loadProject(second.id)).catalog.sha === catalog.sha,
      '删除影响其他项目的共享快照',
    )
    check(await rejects(() => api.renameProject(first.id, '迟到')), '已删除项目被重新创建')
    await api.deleteProject(second.id)
    check(
      (await api.listProjects()).length === 0 && (await api.storageUsage()).catalogs === 0,
      '删除所有项目后仍有孤立图鉴',
    )
    return {
      sources: all.summary.assetCount,
      frames: all.assets.map((a) => a.frames.length),
      collected: all.summary.collectedCount,
      originals: bytes.originals,
      backup: blob.size,
    }
  })
  console.log('项目改名、配额回滚、跨页领取、人工决定和证据、素材隔离、项目空间、备份和关联回归通过', output)
})
