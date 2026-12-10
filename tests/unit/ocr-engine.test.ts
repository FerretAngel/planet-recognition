/** 验证 GPU 故障时以相同的帧切换后端，后续帧复用 CPU 会话。 */
import { expect, test, vi } from 'vitest'
import { createOcrEngine } from '../../src/tasks/ocr-engine'
import type { DecodedFrame } from '../../src/video'

const { sessions, recognizer } = vi.hoisted(() => ({ sessions: vi.fn(), recognizer: vi.fn() }))
vi.mock('../../src/models', () => ({ loadModels: async () => ({}) }))
vi.mock('../../src/runtime', () => ({ createOcrSessions: sessions }))
vi.mock('../../src/recognition', () => ({ createFrameRecognizer: recognizer }))

test('GPU 推理失败后在 CPU 重试原帧并发布实际后端', async () => {
  const gpu = { provider: 'webgpu', release: vi.fn().mockResolvedValue(undefined) }
  const cpu = { provider: 'wasm', release: vi.fn().mockResolvedValue(undefined) }
  sessions.mockResolvedValueOnce(gpu).mockResolvedValueOnce(cpu)
  const gpuFrame = vi.fn().mockRejectedValue(new Error('GPU device lost'))
  const cpuFrame = vi.fn().mockResolvedValue({ index: 7, timestampUs: 7000, lines: [] })
  recognizer.mockResolvedValueOnce(gpuFrame).mockResolvedValueOnce(cpuFrame)
  const engine = await createOcrEngine({ items: [], categories: [], groupTotals: {}, sha: 'test' }, true)
  const source = { index: 7, timestampUs: 7000, frame: {} as VideoFrame } satisfies DecodedFrame
  expect(engine.provider).toBe('webgpu')
  expect(await engine.recognize(source)).toMatchObject({ index: 7 })
  expect(engine.provider).toBe('wasm')
  expect(gpu.release).toHaveBeenCalledOnce()
  expect(gpuFrame.mock.calls[0][0]).toBe(source)
  expect(cpuFrame.mock.calls[0][0]).toBe(source)
  await engine.recognize({ ...source, index: 8 })
  expect(sessions.mock.calls.map(([, preferGpu]) => preferGpu)).toEqual([true, false])
  expect(gpuFrame).toHaveBeenCalledOnce()
  expect(cpuFrame).toHaveBeenCalledTimes(2)
  await engine.release()
  expect(cpu.release).toHaveBeenCalledOnce()
})
