/** 使用双滑块配置后续加入素材时应用的识别阈值。 */

import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Slider } from '@heroui/react'
import { useState } from 'react'
import type { Thresholds } from '../tasks/settings'

/** 阈值设置弹窗的草稿来源和提交行为。 */
interface SettingsProps {
  /** 新素材使用的默认阈值。 */
  initial: Thresholds
  /** 放弃草稿并返回项目。 */
  onDismiss(): void
  /** 提交用户确认的两个阈值。 */
  onApply(values: Thresholds): void
}

/** 两个滑块按一个百分点调整，低阈值和高阈值之间至少相差一个刻度。
 * @param {SettingsProps} props 设置来源和操作回调。
 * @returns {JSX.Element} 阈值草稿及其保存入口。
 */
export function SettingsDialog({ initial, onDismiss, onApply }: SettingsProps) {
  const [range, setRange] = useState(() => {
    const high = Math.max(1, Math.round(initial.high * 100))
    return [Math.min(high - 1, Math.round(initial.low * 100)), high]
  })
  return (
    <Modal isOpen onClose={onDismiss} placement="auto">
      <ModalContent>
        <ModalHeader>识别设置</ModalHeader>
        <ModalBody className="gap-4">
          <Slider
            label="置信度阈值"
            minValue={0}
            maxValue={100}
            step={1}
            value={range}
            getValue={() => ''}
            onChange={(value) => {
              if (!Array.isArray(value)) return
              const [low, high] = value
              if (low < high) setRange(value)
              else if (low !== range[0]) setRange([high - 1, high])
              else setRange([low, low + 1])
            }}
          />
          <div className="grid grid-cols-2 gap-4 text-small">
            <div>
              <p className="font-medium">
                低阈值 <span className="tabular-nums">{range[0]}%</span>
              </p>
              <p className="mt-1 text-tiny text-default-600">高于此值的匹配可进入识别结果。</p>
            </div>
            <div>
              <p className="font-medium">
                高阈值 <span className="tabular-nums">{range[1]}%</span>
              </p>
              <p className="mt-1 text-tiny text-default-600">彩色图标匹配高于此值时可自动收集。</p>
            </div>
          </div>
          <p className="text-tiny text-default-600">应用到之后添加的素材。</p>
        </ModalBody>
        <ModalFooter>
          <Button variant="flat" onPress={onDismiss}>
            取消
          </Button>
          <Button color="primary" onPress={() => onApply({ low: range[0] / 100, high: range[1] / 100 })}>
            应用设置
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}
