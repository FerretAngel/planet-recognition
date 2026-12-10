/** 将 PP-OCRv5 检测概率图还原为有序四边形，并从原图执行透视裁剪。 */
import type * as OpenCV from '@techstark/opencv-js'
import Clipper from 'clipper-lib'
import { length, roundEven } from './color'
import type { Point } from './types'

/** 已初始化的 OpenCV WASM 接口。 */
export type Cv = typeof OpenCV

/** 跟踪函数内创建的 WASM 对象，异常时也能成组释放。 */
export class MatScope {
  /** 逆构造顺序释放的原生句柄。 */
  private readonly values: Array<{ delete(): void }> = []
  /** 登记一个由当前函数持有的原生句柄。
   * @param {T} value 新建的矩阵或矩阵集合。
   * @returns {T} 原对象。
   */
  keep<T extends { delete(): void }>(value: T): T {
    this.values.push(value)
    return value
  }
  /** 回收当前作用域中的矩阵。
   * @returns {void} 所有句柄已释放。
   */
  close(): void {
    for (let i = this.values.length - 1; i >= 0; i--) this.values[i].delete()
    this.values.length = 0
  }
}

/** 检测矩形及框内原概率均值。 */
export interface Box {
  /** 保留全精度以用于透视裁剪。 */
  polygon: Point[]
  /** 框内概率均值。 */
  detectionConfidence: number
}

/** 取得稳定顺序的四个顶点。
 * @param {Cv} cv 已初始化的 OpenCV。
 * @param {OpenCV.RotatedRect} rect 最小外接矩形。
 * @returns {Point[]} 左上、右上、右下、左下。
 */
function orderedPoints(cv: Cv, rect: OpenCV.RotatedRect): Point[] {
  const points = cv.RotatedRect.points(rect).sort((a, b) => a.x - b.x)
  const left = points.slice(0, 2).sort((a, b) => a.y - b.y)
  const right = points.slice(2).sort((a, b) => a.y - b.y)
  return [left[0], right[0], right[1], left[1]].map((p) => [p.x, p.y])
}

/** 根据一个 DB 轮廓确定框内平均概率并做圆角外扩。
 * @param {Cv} cv OpenCV 算子。
 * @param {OpenCV.Mat} contour 检测到的单个轮廓。
 * @param {OpenCV.Mat} probabilities 去补边的有效概率图。
 * @returns {Box | null} 检测图坐标下的文字框。
 */
function contourBox(cv: Cv, contour: OpenCV.Mat, probabilities: OpenCV.Mat): Box | null {
  if (contour.rows < 4) return null
  const rect = cv.minAreaRect(contour)
  if (Math.min(rect.size.width, rect.size.height) < 3) return null
  const points = orderedPoints(cv, rect)
  const xs = points.map((p) => p[0]),
    ys = points.map((p) => p[1])
  const left = Math.max(0, Math.floor(Math.min(...xs))),
    top = Math.max(0, Math.floor(Math.min(...ys)))
  const right = Math.min(probabilities.cols - 1, Math.ceil(Math.max(...xs))),
    bottom = Math.min(probabilities.rows - 1, Math.ceil(Math.max(...ys)))
  const scope = new MatScope()
  try {
    const roi = scope.keep(probabilities.roi(new cv.Rect(left, top, right - left + 1, bottom - top + 1)))
    const mask = scope.keep(cv.Mat.zeros(roi.rows, roi.cols, cv.CV_8U))
    const vertices = scope.keep(
      cv.matFromArray(
        4,
        1,
        cv.CV_32SC2,
        points.flatMap(([x, y]) => [Math.trunc(x - left), Math.trunc(y - top)]),
      ),
    )
    const vector = scope.keep(new cv.MatVector())
    vector.push_back(vertices)
    cv.fillPoly(mask, vector, new cv.Scalar(1))
    const confidence = cv.mean(roi, mask)[0]
    if (confidence < 0.6) return null
    // 在整数坐标中外扩后回到检测概率图坐标。
    const offset = new Clipper.ClipperOffset()
    const path = points.map(([x, y]) => ({ X: roundEven(x * 1024), Y: roundEven(y * 1024) }))
    offset.AddPath(path, Clipper.JoinType.jtRound, Clipper.EndType.etClosedPolygon)
    const expanded: Clipper.Paths = []
    const { width, height } = rect.size
    offset.Execute(expanded, (width * height * 1.5 * 1024) / (2 * (width + height)))
    if (expanded.length !== 1 || expanded[0].length < 4) return null
    const outline = scope.keep(
      cv.matFromArray(
        expanded[0].length,
        1,
        cv.CV_32FC2,
        expanded[0].flatMap((p) => [p.X / 1024, p.Y / 1024]),
      ),
    )
    const output = cv.minAreaRect(outline)
    if (Math.min(output.size.width, output.size.height) < 5) return null
    return { polygon: orderedPoints(cv, output), detectionConfidence: +confidence.toFixed(6) }
  } finally {
    scope.close()
  }
}

/** 在未填充内容区找文字框并映射回原图。
 * @param {Cv} cv OpenCV 算子。
 * @param {Float32Array} data 模型单帧概率。
 * @param {number} stride 模型输出宽度。
 * @param {number} w 检测内容区宽度。
 * @param {number} h 检测内容区高度。
 * @param {number} width 原始图像宽。
 * @param {number} height 原始图像高。
 * @returns {Box[]} 按左上角 y、x 排序的文字框。
 */
export function findBoxes(
  cv: Cv,
  data: Float32Array,
  stride: number,
  w: number,
  h: number,
  width: number,
  height: number,
): Box[] {
  const scope = new MatScope()
  try {
    const probabilities = scope.keep(new cv.Mat(h, w, cv.CV_32F))
    const binary = scope.keep(new cv.Mat(h, w, cv.CV_8U))
    const values = probabilities.data32F,
      mask = binary.data
    for (let y = 0; y < h; y++) {
      values.set(data.subarray(y * stride, y * stride + w), y * w)
      for (let x = 0; x < w; x++) mask[y * w + x] = values[y * w + x] > 0.3 ? 255 : 0
    }
    const contours = scope.keep(new cv.MatVector()),
      hierarchy = scope.keep(new cv.Mat())
    cv.findContours(binary, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE)
    const boxes: Box[] = []
    for (let i = 0; i < Math.min(1000, contours.size()); i++) {
      const contour = contours.get(i)
      try {
        const box = contourBox(cv, contour, probabilities)
        if (!box) continue
        box.polygon = box.polygon.map(([x, y]) => [
          Math.min(width - 1, Math.max(0, (x * width) / w)),
          Math.min(height - 1, Math.max(0, (y * height) / h)),
        ])
        boxes.push(box)
      } finally {
        contour.delete()
      }
    }
    return boxes.sort((a, b) => a.polygon[0][1] - b.polygon[0][1] || a.polygon[0][0] - b.polygon[0][0])
  } finally {
    scope.close()
  }
}

/** 按原图四点透视矫正裁剪，细高文字逆时针旋转。
 * @param {Cv} cv OpenCV 算子。
 * @param {OpenCV.Mat} source 原始 BGR 像素。
 * @param {Point[]} points 原始精度的归序四点。
 * @param {MatScope} owner 裁图所有者。
 * @returns {OpenCV.Mat | null} 可识别的裁图。
 */
export function cropText(cv: Cv, source: OpenCV.Mat, points: Point[], owner: MatScope): OpenCV.Mat | null {
  const [a, b, c, d] = points
  const w = Math.trunc(Math.max(length(a, b), length(d, c)))
  const h = Math.trunc(Math.max(length(a, d), length(b, c)))
  if (w < 2 || h < 2) return null
  const scope = new MatScope()
  try {
    const from = scope.keep(cv.matFromArray(4, 1, cv.CV_32FC2, points.flat()))
    const to = scope.keep(cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w, 0, w, h, 0, h]))
    const transform = scope.keep(cv.getPerspectiveTransform(from, to))
    const image = owner.keep(new cv.Mat())
    cv.warpPerspective(source, image, transform, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE)
    if (h / w >= 1.5) cv.rotate(image, image, cv.ROTATE_90_COUNTERCLOCKWISE)
    return image
  } finally {
    scope.close()
  }
}
