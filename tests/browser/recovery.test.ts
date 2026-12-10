/** 用三帧合成视频独立验证每一种超时、停止、重试和可见性场景。 */
import { assert } from 'vitest'
import { serve, test } from '../browser-fixtures.ts'
import { assertRecovery, runCase } from '../recovery-case.ts'

const scenarios = {
  retry: ['finished', 3],
  resume: ['finished', 3],
  'worker-init-error': ['error', 0],
  'stats-timeout': ['error', 0],
  'stats-stop': ['stopped', 0],
  'frame-timeout': ['error', 1],
  'worker-error': ['error', 1],
  'wrong-pts': ['error', 1],
  'init-timeout': ['error', 0],
  'open-timeout': ['error', 0],
  'decode-timeout': ['error', 0],
  'init-stop': ['stopped', 0],
  'open-stop': ['stopped', 0],
  'decode-stop': ['stopped', 0],
  'frame-stop': ['stopped', 1],
  'retry-stop': ['stopped', 1],
  'pause-stop': ['stopped', 1],
} satisfies Record<string, [string, number]>

test.for(Object.entries(scenarios))('%s', async ([scenario, [status, count]], { browser }) => {
  const server = await serve()
  const result = await runCase(browser, server, 'tests/fixtures/three-frames.mp4', scenario)
  assertRecovery(result, scenario, status, count)
})

test('页面隐藏和前台宽限期间暂停计时，回收迟到的资源', async ({ browser }) => {
  const server = await serve()
  const page = await browser.newPage()
  await page.route('**/visibility-test', (route) => route.fulfill({ contentType: 'text/html', body: '' }))
  await page.goto(new URL('visibility-test', server.resolvedUrls!.local[0]).href)
  const visibility = await page.evaluate(async () => {
    const { foregroundTimeout, waitForForeground } = await import('/src/tasks/watchdog.ts')
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    let expired = false
    let hidden = false
    Object.defineProperty(document, 'hidden', { get: () => hidden })
    foregroundTimeout(
      100,
      () => {
        expired = true
      },
      170,
    )
    await delay(55)
    hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    await delay(165)
    const duringHidden = expired
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    await delay(100)
    const duringGrace = expired
    await delay(110)
    // 不可取消的底层操作晚于 stop 返回资源，确保回收回调仍然执行。
    const controller = new AbortController()
    let cleaned = false
    const pending = waitForForeground(delay(60), {
      milliseconds: 100,
      signal: controller.signal,
      message: '超时',
      onLate: () => {
        cleaned = true
      },
    })
    controller.abort()
    await pending.catch(() => undefined)
    await delay(85)
    return { duringHidden, duringGrace, expired, cleaned }
  })
  assert.deepEqual(visibility, { duringHidden: false, duringGrace: false, expired: true, cleaned: true })
})
