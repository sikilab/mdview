# 更新日志 / Change Log

MD View 的所有重要变更都会记录在此文件中。
All notable changes to MD View are documented in this file.

## [0.0.18] - 2026-12-24

### 中文

感谢 [@fengweiyu](https://github.com/fengweiyu) 提交的 [PR #1](https://github.com/sikilab/mdview/pull/1)，本版本保留其原始提交及 Mermaid、查看器和图片解析等贡献，并在此基础上进行安全整改和功能增强。

- **双向定位**：编辑器光标与预览精准同步；段落、表格行、列表、标题和代码块对应高亮。单击预览反向定位源文档；关掉滚动同步仍可使用高亮和点击定位。
- **文字格式**：新增加粗、斜体、删除线、七种文字颜色、高亮、链接及恢复颜色工具栏。
- **图片管理**：本地图片多选、macOS PNG/TIFF 和 Windows PNG 剪贴板、HTTPS 图片直接插入。支持预览内等比例拖拽缩放、双击复原及尺寸写回 Markdown；精确定位新插入的图片，修复特殊文件名路径编码。
- **Mermaid**：流程图、时序图，深浅主题，ELK 布局及图表/源码切换；放大、拖动和缩放查看器。沿用 PR #1 的 Mermaid 10.9.8 兼容性方案。
- **安全及稳定性**：原始 HTML 转义、链接协议及本地资源路径限制、CSP 和 SVG 清洗；校验预览消息、文档版本及选择范围，避免跨文档误操作；长异常行安全显示原文。
- **回归验证**：生产与完整项目依赖的已知漏洞扫描为 0；安全单测、模拟扩展宿主及 Chromium 回归通过，维护者已完成 Mac 验收。尚未对 Windows 及旧版 VS Code 宿主完成真机复测。

### English

Thanks to [@fengweiyu](https://github.com/fengweiyu) for [PR #1](https://github.com/sikilab/mdview/pull/1). This release preserves the original contribution and builds on its Mermaid, viewer and image-resolution improvements with security fixes and new functionality.

- **Two-way navigation:** accurate editor-to-preview synchronization, persistent highlights for paragraphs, table rows, lists, headings and code blocks, and click-to-source navigation even with scroll sync disabled.
- **Text formatting:** toolbar for bold, italic, strikethrough, seven text colors, highlight, links and color reset.
- **Images:** multi-select local files, macOS PNG/TIFF and Windows PNG clipboard support, direct HTTPS image insertion, proportional preview resizing, double-click reset and saved Markdown widths. Correctly reveal the inserted image and encode special filenames.
- **Mermaid:** flowcharts and sequence diagrams with light/dark themes, ELK layout, diagram/source switch and a resizable pan/zoom viewer. Retains the Mermaid 10.9.8 compatibility approach from PR #1.
- **Security and stability:** escaped raw HTML, restricted URL schemes and local paths, CSP and sanitized SVG; versioned preview messages and validated edit targets prevent stale cross-document edits. Pathological long lines safely fall back to escaped text.
- **Verification:** zero known vulnerabilities in project dependency audits; security unit tests, mocked extension host and Chromium regressions passed, followed by maintainer Mac acceptance. Real Windows and legacy VS Code host regression testing remains outstanding.

## [0.0.11] - 2026-12-18 (PR #1 contribution notes / 贡献记录，纳入 0.0.18)

### 中文

- 兼容 VS Code 1.70（Windows 7 可用的最后版本）：mermaid 由 11 降至 10.9.8（内置 ELK 布局、面向旧版浏览器的兼容线）。
- 修复 VS Code 1.70 上所有 Mermaid 图表停留在“正在渲染图表...”：该版本 webview 对 `.mjs` 返回 `application/unknown` 导致模块入口无法执行，现改用 `.js` 入口（`media/mermaid-entry.js`）加载 mermaid，新版 VS Code 同样适用。
- 修复 VS Code 1.70 上图表渲染成功但卡片内空白：旧版 Chromium 对插入到 flex 容器的 SVG 可能计算为 0 尺寸，现渲染后显式写入自然宽度并将容器改为块级布局。
- 时序图默认贴合预览卡片宽度、高度随图，去除两侧留白与 480px 高度限制。
- 流程图 subgraph 分组框默认的紫色底色改为透明底 + 中性描边（默认主题按嵌套层级由节点主色派生）。
- 时序图留白大幅缩减：放大查看器内边距 40→10px，时序图自身外边距左右 50→12.5、上下 10→5。
- 放大查看器默认尺寸贴合图表自然尺寸（限制在视口内），窄窗口下按工具栏折行后的实际高度计算；内容区改为白色背景，与预览卡片一致。
- VSIX 体积从约 8.7 MB 降至约 1.3 MB：mermaid 压缩构建已内联依赖，仅打包实际加载的文件。
- 图片引用解析增强：支持 <路径> 包裹、"标题" 后缀、%XX 编码与 ?query/#fragment，/ 开头按文档目录解析；本地图片未找到时显示带路径的占位提示。
- Mermaid 放大查看器支持拖动四边与四角调整窗口尺寸，拖动标题栏可移动窗口位置。
- 查看器尺寸在会话内记忆（关闭再打开保持上次尺寸），双击任一拉伸手柄可重置为默认尺寸并居中。
- 拉伸时窗口不会超出视口边距；视口尺寸变化时查看器自动限制回可视范围。

### English

- Compatible with VS Code 1.70 (the last release for Windows 7): mermaid downgraded from 11 to 10.9.8 (bundled ELK layout, the compatibility line for older browsers).
- Fixed all Mermaid diagrams stuck at "rendering" on VS Code 1.70: its webview serves `.mjs` files with `application/unknown`, so the module entry could not execute. Mermaid is now loaded through a `.js` entry (`media/mermaid-entry.js`), which works on newer VS Code versions as well.
- Fixed diagrams rendering successfully but appearing blank inside the card on VS Code 1.70: old Chromium may size an SVG inserted into a flex container as 0x0. The natural width is now written explicitly after rendering and the container uses block layout.
- Sequence diagrams now fit the preview card width with the height following the diagram, removing side whitespace and the 480px height cap.
- Flowchart subgraph boxes no longer use the purple default fill; they now have a transparent background with a neutral border (the default theme derives per-level surface colors from the node color).
- Sequence diagram whitespace greatly reduced: viewer padding 40→10px; the diagram's own margins: horizontal 50→12.5, vertical 10→5.
- The viewer's default size now fits the diagram's natural size (bounded by the viewport), accounting for toolbar wrapping in narrow windows; the content area now has a white background matching the preview card.
- VSIX reduced from about 8.7 MB to about 1.3 MB: mermaid's minified build inlines its dependencies, so only the files actually loaded are packaged.
- Image reference parsing improved: supports <path> wrapping, "title" suffixes, %XX encoding and ?query/#fragment; a leading / resolves against the document directory; missing local images show a placeholder with the path.
- The Mermaid viewer now supports resizing by dragging any edge or corner, and moving by dragging the toolbar.
- Viewer size is remembered for the session (reopening keeps the last size); double-clicking any resize handle resets to the default size and recenters.
- Resizing never pushes the window past the viewport margins, and the viewer is kept visible when the viewport size changes.

## [0.0.10] - 2026-07-20

### 中文

- 优化发布包体积，排除依赖中的示例、测试、文档、源码映射和未使用的备用构建文件。
- 将 VSIX 压缩包从约 23.65 MB 减少到约 8.68 MB，解压后的扩展内容从约 67 MB 减少到约 24 MB。

### English

- Reduced the published package size by excluding dependency examples, tests, docs, source maps, and unused alternate build artifacts.
- Reduced the VSIX from about 23.65 MB to about 8.68 MB, and the unpacked extension from about 67 MB to about 24 MB.

## [0.0.9] - 2026-07-20

### 中文

- 修复输入 Markdown 时预览区刷新产生的滚动事件会反向带动编辑区滚动的问题。
- 优化双向滚动同步的主控侧判断：鼠标或焦点在哪一侧，就以该侧为基准同步另一侧。
- 开启滚动同步时，编辑区输入过程不会再被预览区滚动强制影响。

### English

- Fixed preview refresh scroll events incorrectly driving the editor while typing Markdown.
- Improved bidirectional scroll sync source detection: the side under the pointer or focus now drives the other side.
- When scroll sync is enabled, editor typing is no longer forced to move by preview-side scrolling.

## [0.0.8]

### 中文

- 新增 Mermaid 图表预览，使用 ELK 布局，并支持图表与源码切换。
- Mermaid 图表支持弹窗放大、滚轮缩放、拖动画布和重置视图。
- Mermaid 图表及源码展示跟随 VS Code / Cursor 的明暗主题。
- 优化内嵌 Mermaid 图表尺寸：小型图表不再被强制放大，并限制预览最大高度。
- 修复复用预览面板并切换不同目录的 Markdown 文件后，本地图片无法显示的问题。

### English

- Added Mermaid diagram preview with ELK layout and diagram/source switching.
- Added an enlarged Mermaid viewer with wheel zoom, drag-to-pan, and reset controls.
- Mermaid diagrams and source code now follow the VS Code / Cursor light or dark theme.
- Improved inline Mermaid sizing so small diagrams are not enlarged, with a maximum preview height.
- Fixed local images failing to load after reusing the preview panel for Markdown files in different directories.

## [0.0.7]

### 中文

- 支持从本机选择图片插入：可使用“MD View: 插入图片”命令或预览工具栏中的“插入图片”。
- 所选图片会复制到文档同级的 `images` 目录并插入 Markdown 引用。
- 已位于该文档 `images` 目录及其子目录中的图片只插入引用，不重复复制。
- 支持一次选择多张图片，并按选择顺序逐行插入。

### English

- Added local image insertion from the “MD View: Insert Image” command and preview toolbar.
- Selected images are copied into the document's sibling `images` directory and inserted as Markdown references.
- Images already under the document's `images` directory are referenced without being copied again.
- Added multi-image selection and insertion in selection order, one image per line.

## [0.0.6]

### 中文

- 优化编辑区与预览区的双向滚动同步，减少跟随定位时的抖动。

### English

- Improved bidirectional scroll synchronization between the editor and preview to reduce positioning jitter.
