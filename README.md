# 星布谷地图鉴助手

简体中文 · [English](README.en.md)

把《星布谷地》的图鉴录屏或截图添加到浏览器，自动整理收集进度。每个存档可以建成一个独立项目，分多次识别，也可以直接手动标记。支持生物、植物、菜肴、家具、服饰和杂物六类图鉴，收集进度可与 [planet_wiki](https://github.com/jesongit/planet_wiki) 的手账交换。

## 快速开始

开发环境使用 Node.js 22.12 或更高版本和 pnpm 10。在仓库根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

使用 Chromium 或 Safari 打开终端显示的本地地址。首次启动会下载两份 PaddleOCR ONNX 模型，校验 SHA-256 后保存在 `public/models/`。已有模型通过校验后会复用。浏览器从站点加载模型并在本机推理，视频、截图和识别证据保存在当前浏览器的 IndexedDB 中。

离线构建时，可将[模型清单](src/model-assets.json)中的两份原始 tar 包放在同一目录，先运行 `pnpm prepare:models --archive-dir /path/to/archives`，再正常开发或构建。

## 从录屏整理图鉴

1. 首次打开会进入「初始项目」。可直接改名，或在「我的项目」中为另一个存档新建项目。
2. 点击「添加素材」，选择一份或多份图鉴录屏或截图。新素材显示「准备就绪」，点击行内的开始按钮或「全部开始」才会排队。暂停会保留进度并让下一项开始，继续时回到队尾。
3. 在图鉴中按名称、ID、分类或识别状态筛选。点击卡片上的「结果」查看来源画面，第一张是文字置信度最高的证据。可以左右切换，回看其他素材或视频帧。
4. 在卡片上点「收集」或「取消收集」即可校对。手动决定优先，后续识别到同一条目时仍会追加证据。录屏滚动时，标题或排序浮层可能遮住图标，可据原帧修正。

左下角的后台任务面板可查看各线程所属项目和调整并发上限。切换项目时队列继续运行。浏览器冻结标签页时任务随之挂起。关闭或刷新后，再次打开应用会从已保存的帧恢复中断的任务。项目详情的「空间管理」可查看占比，分别清理原始素材、识别证据、自动结果或手动标记。保留原始素材可随时回看对应画面。

## Wiki 手账导入导出

每个项目详情页都有「导入」和「导出」。导入支持 Wiki **v3、v4** 手账 JSON，导出统一使用 **v4**。`version` 标记手账文件格式，`dataVersion` 标记来源图鉴数据版本。[Wiki 手账格式定义](https://github.com/jesongit/planet_wiki/blob/main/src/lib/journal-backup.ts)

导入时先比较当前项目和文件中的收集进度，显示新增、移除和导入后总数。确认后将文件中的收集状态应用到该项目。应用按 Wiki 专题和字符串 ID 对应图鉴，例如菜肴使用菜谱 ID，作物变体和花卉使用植株 ID。心愿单、材料清单、生物星级以及当前词库未收录的专题条目会随项目保留，以便再次导出。

手账适合在工具之间传递收集进度。项目名称、原始素材、任务进度和逐帧 OCR 证据留在本机。清除浏览器站点数据前，请导出需要的手账并单独保存原文件。

## 识别原理

1. **解码。** Mediabunny 读取本地视频轨道，WebCodecs 按显示顺序提供视频帧。一张截图作为一帧处理。调度 Worker 按可用识别线程的数量分发帧，分批保存结果，用素材、帧号和时间戳定位原始证据。
2. **读出名称。** PP-OCRv5 Mobile 先在整帧中检测文字框，随后做透视裁切、批量文字识别和 CTC 解码。每个识别线程复用模型会话。ONNX Runtime Web 优先尝试 WebGPU，也可使用 WebAssembly。
3. **匹配图鉴。** 规范化文本后排除问号、界面控件及带进度的分组标题，先精确匹配项目词库，再用编辑距离查找近似名称。明确的大分类标题能缩小候选范围。只有定位到唯一条目的文字才会成为卡片证据。
4. **判断收集。** 根据名称框和同行间距定位其上方图标，将原图的 HSV 颜色与邻近背景对照。浅色图标还会复核主体范围内的颜色分布。默认文字置信度超过 50% 可保留唯一匹配证据，超过 65% 且图标判定为彩色时自动收集。识别设置可调整新素材的两个阈值。

图鉴词库和图像来自同一份 Wiki 提交，项目创建时固定词库版本。模型和字典按清单校验，可在开发时更新图鉴资源。[识别实现](src/recognition/) · [模型清单](src/model-assets.json) · [图鉴同步脚本](scripts/sync-catalog.mjs)

## 构建和部署

在 GitHub 仓库的 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。将包含 [Pages 工作流](.github/workflows/pages.yml) 的代码推送到 `main` 后，GitHub 会安装依赖、准备并校验 OCR 模型、构建并发布整个 `dist/`。部署成功后，在工作流的 `deploy` 任务中可以打开站点。需要重新部署时，在 **Actions → Deploy to GitHub Pages → Run workflow** 选择 `main`。

构建时会从 Pages 读取站点路径。项目页使用 hash 路由，例如 `/planet-recognition/#/projects/<项目 ID>`。刷新或直接打开这个地址都会加载站点首页，再从当前浏览器的本地存储读取项目。

在本地生成静态文件并预览：

```sh
pnpm run build
pnpm run preview
```

本地开发可使用 `localhost`。初始化会检查安全上下文、WebCodecs、Worker、OffscreenCanvas、IndexedDB 和模型推理能力，缺少必要能力时会提示更换浏览器。具体视频能否打开取决于设备支持的编解码器。

## 开发与测试

测试使用 TypeScript 编写，由 Vitest 运行。单元测试直接调用名称匹配和模型准备逻辑。浏览器测试通过 Playwright 驱动 Chromium，验证 IndexedDB 配额回滚、手账交换、实时结果和 Worker 故障恢复。三帧合成视频已随测试提交。

```sh
pnpm typecheck                                 # 严格检查应用、配置和测试的类型
pnpm format                                    # 用 Biome 格式化项目代码
pnpm lint                                      # 只运行静态检查
pnpm check                                     # 与 CI 相同的格式、导入和 lint 检查
pnpm check:fix                                 # 应用格式化和可安全自动修复的更改
pnpm test:unit                                 # 单元测试
pnpm test:watch                                # 修改文件时重跑单元测试
pnpm exec playwright-core install chromium     # 首次运行浏览器测试
pnpm test                                      # 全部公开测试
pnpm test:browser                              # 仅浏览器集成测试
```

Linux 若缺少浏览器系统库，可以使用 `pnpm exec playwright-core install --with-deps chromium`。已有 Chromium 时，可设置 `CHROMIUM_PATH` 指向它的可执行文件。对 `main` 的拉取请求和推送都会运行这两组测试，并执行包含 TypeScript 检查的生产构建，再用三帧合成视频验证两份 OCR 模型的实际推理。

### 本地录屏验收

使用自己的录屏可检查逐帧解码、模型推理和证据定位。在仓库根目录运行以下命令。

```sh
pnpm prepare:models
RECORDING_PATH=/path/to/clip.mp4 pnpm test:recordings foundation
```

固定帧识别、分类计数及界面校对使用特定基准录屏的人工期望值。持有原始素材的维护者可将视频放在 `input/PixPin_2026-12-08_16-49-03.mp4`，将同名的 `.expected.json` 放在旁边；也可用 `RECORDING_PATH` 和 `EXPECTED_PATH` 指定路径。运行 `pnpm build` 后执行 `pnpm test:recordings`。可追加文件名筛选，如 `pnpm test:recordings recognition`。界面、后台及真实恢复测试使用 FFmpeg，可设置 `FFMPEG_PATH`。请将私人录屏、截图和手账留在本地。

对整段录屏分段验收时，使用独立工作目录保存中间结果。下例使用 POSIX shell，分段编号从 0 开始。

```sh
export EVIDENCE_DIR=/path/to/work/parts
pnpm test:evidence task-parts                         # 准备分段并校验像素和时间戳
PARTS=0,1 pnpm test:evidence task-parts               # 按清单分批运行全部分段
PARTS=progress pnpm test:evidence task-parts          # 查看已完成的帧
PARTS=summary pnpm test:evidence task-parts           # 完成所有分段后核对计数
FRAMES_OUTPUT=/path/to/reference.json pnpm test:recordings recognition
REFERENCE_FRAMES=/path/to/reference.json REPLAY_DIR=/path/to/new-output pnpm test:evidence task-colors
```

更新上游图鉴快照可运行 `pnpm sync:catalog`。

## 许可证

项目代码使用 [MIT 许可证](LICENSE)。
