/** Worker 可序列化的单帧证据，不含阈值、人工修改和 DOM 资源。 */

/** 原图中的有序像素坐标（x、y）。 */
export type Point = [number, number]

/** 匹配到名称后的图标区域及实际取色结果。 */
export interface IconEvidence {
  /** 原图半开窗口坐标。 */
  xyxy: [number, number, number, number]
  /** HSV 颜色判断。 */
  status: 'colored' | 'low_saturation' | 'uncertain'
  /** 基于局部色度的点亮依据或无法确定颜色的原因。 */
  reason: 'clipped_region' | 'color_matches_background' | 'borderline_saturation' | 'localized_chroma' | null
  /** 图标可见面积占预期面积的比例。 */
  coverage: number
  /** 取色窗内的高饱和度像素比例。 */
  saturatedFraction: number | null
  /** 执行浅色复核时的主体色彩面积比例，旧版证据没有此字段。 */
  paleFraction?: number
  /** 相邻背景带中的最低高饱和度比例。 */
  backgroundFraction: number
  /** 推断的图鉴格距和来源。 */
  spacing: number
  /** 格距的几何依据。 */
  spacingSource: 'row' | 'frame' | 'text_height'
  /** 标签左右边长的均值。 */
  labelHeight: number
}

/** 检测与 CTC 解码后得到的一条原始文字行。 */
export interface OcrLine {
  /** 未规范化的 OCR 原文。 */
  text: string
  /** CTC 保留字符置信度的均值。 */
  confidence: number
  /** 文字矩形在 DB 概率图上的均值。 */
  detectionConfidence: number
  /** 顺序为左上、右上、右下、左下的原图坐标。 */
  polygon: Point[]
}

/** 文字行及逐帧匹配、取色的原始证据。 */
export interface LineEvidence extends OcrLine {
  /** NFKC 和去空白后的词。 */
  normalized: string
  /** 文字过滤和名称匹配结果。 */
  match: 'ignored' | 'exact' | 'approximate' | 'unmatched'
  /** 并列名称、同名条目均保留，按词库顺序排列。 */
  candidateIds: number[]
  /** 最近候选的编辑距离，无候选时为空。 */
  distance: number | null
  /** 忽略文字的具体原因。 */
  ignoredReason: string | null
  /** 精确匹配的名称也属于分组标题。 */
  alsoGroupTitle: boolean
  /** 精确或近似候选的颜色证据。 */
  icon: IconEvidence | null
}

/** 一帧的全部文字行，用原始帧序号和微秒时间定位。 */
export interface FrameEvidence {
  /** 从零开始的显示帧序号。 */
  index: number
  /** 来源视频中的显示时间。 */
  timestampUs: number
  /** 包含未匹配、忽略及有效候选的记录。 */
  lines: LineEvidence[]
}
