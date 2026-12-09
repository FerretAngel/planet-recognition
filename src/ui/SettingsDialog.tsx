/** 配置新任务，或在任务结束后仅调整用于结果分类的两个阈值。 */
import { useState } from 'react'
import { Button, Input, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react'
import { maxWorkers, validThresholds, type TaskSettings } from '../tasks/settings'

/** 设置弹窗的草稿来源和提交行为。 */
interface SettingsProps {
  /** 新任务默认设置或当前任务的阈值与原始并发数。 */
  initial: TaskSettings
  /** 结束后的任务仅允许调整分类阈值。 */
  resultsOnly: boolean
  /** 返回调用页面。 */
  onDismiss(): void
  /** 校验通过后交回快照。 */
  onApply(values: TaskSettings): void
}

/** 在独立草稿中校验阈值和并发数量。
 * @param {SettingsProps} props 当前任务设置与提交回调。
 * @returns {JSX.Element} 设置弹窗。
 */
export function SettingsDialog({ initial, resultsOnly, onDismiss, onApply }: SettingsProps) {
  const [high, setHigh] = useState(String(initial.high))
  const [low, setLow] = useState(String(initial.low))
  const [workers, setWorkers] = useState(String(initial.workers))
  const values = { high: Number(high), low: Number(low), workers: Number(workers) }
  const highValid = high.trim() !== '' && Number.isFinite(values.high) && values.high > 0 && values.high <= 1
  const valid = high !== '' && low !== '' && validThresholds(values)
  const limit = maxWorkers()
  const countValid = resultsOnly || (Number.isInteger(values.workers) && values.workers >= 1 && values.workers <= limit)
  return <Modal isOpen onClose={onDismiss} placement="auto" scrollBehavior="inside"><ModalContent>
    <ModalHeader>{resultsOnly ? '调整结果阈值' : '识别设置'}</ModalHeader>
    <ModalBody>
      <Input type="number" inputMode="decimal" label="高置信度阈值" min="0" max="1" step="0.01" value={high} onValueChange={setHigh}
        isInvalid={!highValid} errorMessage="高阈值须大于 0 且不超过 1。" />
      <Input type="number" inputMode="decimal" label="低置信度阈值" min="0" max="1" step="0.01" value={low} onValueChange={setLow}
        isInvalid={low.trim() === '' || values.low < 0 || values.low >= 1 || (highValid && !valid)} errorMessage="请填写 0 至 1 的数值，低阈值须小于高阈值。" />
      {!resultsOnly && <Input type="number" inputMode="numeric" label="并行 Worker 数" min={1} max={limit} step={1}
        value={workers} onValueChange={setWorkers} isInvalid={!countValid} errorMessage={'请输入 1 至 ' + limit + ' 的整数。'} />}
    </ModalBody>
    <ModalFooter><Button variant="flat" onPress={onDismiss}>取消</Button>
      <Button color="primary" isDisabled={!valid || !countValid} onPress={() => onApply(values)}>应用设置</Button></ModalFooter>
  </ModalContent></Modal>
}
