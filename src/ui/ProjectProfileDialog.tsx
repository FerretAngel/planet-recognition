/** 统一编辑名称和游戏资料，并在写入草稿前检查剪贴板文本。 */
import {
  Button,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Tab,
  Tabs,
} from '@heroui/react'
import { ClipboardPaste } from 'lucide-react'
import { useRef, useState } from 'react'
import { identifiers, nativeFlowers, type ProjectProfile, pastedIdentifier } from '../projects/profile'

/** 资料编辑器的初值和事务操作。 */
interface ProfileProps {
  /** 当前项目的资料。 */
  initial: ProjectProfile
  /** 保存中的操作状态。 */
  busy: boolean
  /** 来自持久化操作的错误。 */
  error: string
  /** 一次性提交完整草稿。 */
  onSave(profile: ProjectProfile): Promise<boolean>
  /** 返回工作区。 */
  onClose(): void
}

/** 提供一次提交或取消的资料表单。
 * @param {ProfileProps} props 已存资料、写入状态及操作。
 * @returns {JSX.Element} 资料编辑弹窗。
 */
export function ProjectProfileDialog({ initial, busy, error, onSave, onClose }: ProfileProps) {
  const [draft, setDraft] = useState(() => {
    // 早期项目可能只填过花种，按已有资料还原初始星球。
    const galaxy =
      initial.galaxy ||
      Object.keys(nativeFlowers).find((key) => nativeFlowers[key].includes(initial.flower ?? '')) ||
      '禾夏'
    return {
      name: initial.name,
      uid: initial.uid,
      starCode: initial.starCode,
      galaxy,
      flower: initial.flower || nativeFlowers[galaxy][0],
    }
  })
  const [messages, setMessages] = useState({ uid: '', starCode: '' })
  const requests = useRef({ uid: 0, starCode: 0 })
  const flowers = nativeFlowers[draft.galaxy]
  const fields = ['uid', 'starCode'] as const

  /** 只有完整、格式正确的标识才替换字段原值。
   * @param {keyof typeof identifiers} field 当前字段。
   * @param {string} text 剪贴板文本。
   * @returns {void} 更新草稿或显示具体格式提示。
   */
  function applyPaste(field: keyof typeof identifiers, text: string) {
    const value = pastedIdentifier(field, text)
    setMessages((previous) => ({ ...previous, [field]: value ? '' : identifiers[field].hint }))
    if (value) setDraft((previous) => ({ ...previous, [field]: value }))
  }

  /** 读取系统剪贴板，忽略用户继续输入后才返回的旧值。
   * @param {keyof typeof identifiers} field 目标字段。
   * @returns {Promise<void>} 在字段旁报告读取或校验结果。
   */
  async function readClipboard(field: keyof typeof identifiers) {
    const request = ++requests.current[field]
    try {
      const text = await navigator.clipboard.readText()
      if (request === requests.current[field]) applyPaste(field, text)
    } catch {
      if (request === requests.current[field])
        setMessages((previous) => ({ ...previous, [field]: '无法读取剪贴板，请在输入框中使用系统粘贴。' }))
    }
  }

  return (
    <Modal isOpen onClose={onClose} scrollBehavior="inside">
      <ModalContent>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={async (event) => {
            event.preventDefault()
            if (await onSave(draft)) onClose()
          }}
        >
          <ModalHeader>编辑项目资料</ModalHeader>
          <ModalBody className="gap-5">
            <Input
              autoFocus
              isRequired
              label="名称"
              labelPlacement="outside"
              placeholder="输入名称"
              value={draft.name}
              onValueChange={(name) => setDraft((previous) => ({ ...previous, name }))}
            />
            {fields.map((field) => {
              const rule = identifiers[field]
              const value = draft[field] || ''
              const message = messages[field] || (value && !rule.pattern.test(value) ? rule.hint : '')
              return (
                <Input
                  key={field}
                  label={rule.label}
                  labelPlacement="outside"
                  placeholder={field === 'uid' ? '9 位数字' : '8 位大写字母或数字'}
                  value={value}
                  inputMode={field === 'uid' ? 'numeric' : 'text'}
                  autoCapitalize={field === 'starCode' ? 'characters' : 'none'}
                  isInvalid={!!message}
                  errorMessage={message}
                  onPaste={(event) => {
                    event.preventDefault()
                    requests.current[field]++
                    applyPaste(field, event.clipboardData.getData('text/plain'))
                  }}
                  onValueChange={(text) => {
                    requests.current[field]++
                    setMessages((previous) => ({ ...previous, [field]: '' }))
                    setDraft((previous) => ({ ...previous, [field]: text }))
                  }}
                  endContent={
                    <Button
                      isIconOnly
                      size="sm"
                      variant="light"
                      type="button"
                      className="shrink-0 text-default-500"
                      aria-label={'从剪贴板粘贴' + rule.label}
                      title={'从剪贴板粘贴' + rule.label}
                      onPress={() => readClipboard(field)}
                    >
                      <ClipboardPaste size={16} aria-hidden />
                    </Button>
                  }
                />
              )
            })}
            <div className="grid gap-2">
              <span id="profile-galaxy-label" className="text-small text-foreground">
                初始星球
              </span>
              <Tabs
                fullWidth
                aria-labelledby="profile-galaxy-label"
                selectedKey={draft.galaxy}
                onSelectionChange={(key) => {
                  const galaxy = String(key)
                  setDraft((previous) =>
                    previous.galaxy === galaxy
                      ? previous
                      : { ...previous, galaxy, flower: nativeFlowers[galaxy][0] },
                  )
                }}
              >
                {Object.keys(nativeFlowers).map((name) => (
                  <Tab key={name} title={name} />
                ))}
              </Tabs>
            </div>
            <div className="grid gap-2">
              <span id="profile-flower-label" className="text-small text-foreground">
                初始花种
              </span>
              <Tabs
                fullWidth
                aria-labelledby="profile-flower-label"
                selectedKey={draft.flower}
                onSelectionChange={(key) => setDraft((previous) => ({ ...previous, flower: String(key) }))}
              >
                {flowers.map((name) => (
                  <Tab key={name} title={name} />
                ))}
              </Tabs>
            </div>
            {error && (
              <p role="alert" className="text-small text-danger">
                {error}
              </p>
            )}
          </ModalBody>
          <ModalFooter>
            <Button variant="flat" type="button" onPress={onClose}>
              取消
            </Button>
            <Button
              color="primary"
              type="submit"
              isDisabled={
                busy ||
                !draft.name.trim() ||
                fields.some((field) => !!draft[field] && !identifiers[field].pattern.test(draft[field] ?? ''))
              }
            >
              保存
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  )
}
