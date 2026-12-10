/** 项目资料及游戏标识的本地格式校验，供编辑器和存储事务复用。 */
export interface ProjectProfile {
  /** 项目的显示名称。 */
  name: string
  /** 九位玩家 UID，保留前导零。 */
  uid?: string
  /** 八位星空码。 */
  starCode?: string
  /** 玩家开局选择的星系。 */
  galaxy?: string
  /** 开局星球的原生花种。 */
  flower?: string
}

export const nativeFlowers: Record<string, string[]> = {
  禾夏: ['月季', '百合', '雏菊'],
  塔法: ['向日葵', '朱顶红', '帝王花'],
}

export const identifiers = {
  uid: { label: 'UID', pattern: /^[0-9]{9}$/, hint: 'UID 应为 9 位数字' },
  starCode: { label: '星空码', pattern: /^[A-Z0-9]{8}$/, hint: '星空码应为 8 位大写英文字母或数字' },
} as const

/** 验证完整字段后才允许粘贴，兼容带有当前字段标签的复制文本。
 * @param {keyof typeof identifiers} field 粘贴目标。
 * @param {string} text 剪贴板原始文本。
 * @returns {string | undefined} 有效的游戏标识，否则返回空结果。
 */
export function pastedIdentifier(field: keyof typeof identifiers, text: string): string | undefined {
  const value = text.trim().replace(field === 'uid' ? /^UID\s*[:：]\s*/i : /^星空码\s*[:：]\s*/, '')
  return identifiers[field].pattern.test(value) ? value : undefined
}

/** 统一清理可选字段并检查跨字段约束。
 * @param {ProjectProfile} draft 将要保存的表单值。
 * @returns {ProjectProfile} 可持久化的字段，无效值抛出具体错误。
 */
export function validateProfile(draft: ProjectProfile): ProjectProfile {
  const name = draft.name.trim()
  if (!name) throw new Error('名称不能为空')
  const { uid, starCode, galaxy, flower } = draft
  if (uid && !identifiers.uid.pattern.test(uid)) throw new Error(identifiers.uid.hint)
  if (starCode && !identifiers.starCode.pattern.test(starCode)) throw new Error(identifiers.starCode.hint)
  if (galaxy && !Object.hasOwn(nativeFlowers, galaxy)) throw new Error('请选择有效的初始星系')
  const choices = galaxy ? nativeFlowers[galaxy] : Object.values(nativeFlowers).flat()
  if (flower && !choices.includes(flower)) throw new Error('请选择对应星系的初始花种')
  return {
    name,
    uid: uid || undefined,
    starCode: starCode || undefined,
    galaxy: galaxy || undefined,
    flower: flower || undefined,
  }
}
