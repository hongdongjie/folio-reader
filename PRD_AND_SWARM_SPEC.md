# Folio — 完整需求规格与阶段 2 Swarm 开发手册

> 本文档是 `Folio`（纯 EPUB 与 AI 伴读原生轻量阅读器）的**唯一需求真相与阶段 2 并行实施蓝图**。阶段 1 已完成前端交互原型定稿、Tauri v2 骨架搭建与核心契约冻结；阶段 2 由 Swarm 多 Agent 协作完成全量后端、前端、同步、迁移与验收。

---

## 1. 项目定位、路径与运行环境

- **项目目录（开发仓库）**：当前仓库根目录（Git `main` 分支）
- **历史参考仓库（严禁修改，仅作业务逻辑与协议对照）**：旧版 `koodo-reader` 仓库
- **旧生产数据目录（严格只读迁移源，严禁写入或删除）**：
  - 默认：`%APPDATA%\Koodo AI Reader`
  - 自定义库位置：需按旧版 Koodo 的方式从其 Chromium `Local Storage/leveldb` 只读探测，并支持用户在 UI 中手动指定路径。
- **编译环境要求**：
  - Rust / Cargo 工具链、Node.js 22+、Windows `WebView2`。
  - **Rust 链接前置检查**：编译 Tauri v2 后端需要 Visual Studio 2022 C++ Build Tools（MSVC + Windows SDK），可使用 `scripts/install-msvc-d.ps1` 安装。启动 Rust 编译前应先核验 `cl.exe` / `link.exe` 是否可用。

---

## 2. 已锁定的产品需求与交互规格

### 2.1 格式与定位
- **仅支持 EPUB**：彻底剔除 PDF、MOBI、AZW3、漫画、DOCX、OCR、TTS、多云盘、多语言 i18n、阅读统计图表与独立重型笔记库。
- **原生全中文界面**：无 i18n 抽象层，所有文案直接采用自然简洁的中文。
- **极致冷启动目标**：Tauri v2（Rust + 系统 WebView2）+ Vite 按需拆包，无阻塞首屏脚本，目标冷启动 `<0.5s`。

### 2.2 窗口模型与导航规则
- **单窗口多标签页**：顶部标签栏最左侧固定为 `书架` 首页，可同时打开多本 EPUB 标签并瞬时切换。
- **每本书记忆上次阅读视图（`lastView`）**：
  - 书籍上次停在 `epub`（例如不需要总结的小说）→ 再次打开直接进 EPUB 原文视图；
  - 书籍上次停在 `summary` → 若已有总结直接进总结阅读视图（恢复上次锚点），若无总结进总结生成准备页；
  - 新导入且尚无总结记录（`lastView = 'auto'`）→ 进入简洁的「章节选择与总结生成页」，顶部右上角提供一键切到 EPUB 原文视图。

### 2.3 视觉与主题体系（写味 / Savor）
- **完全对齐思源「写味」主题色彩**（源自 `https://github.com/royc01/notion-theme`，高保真交互参考见 `docs/prototype.html`，Token 见 `src/styles/tokens.css`）：
  - **默认主题 `sugar`（写味 · 糖）**：外框/顶栏/侧栏 `#F0ECE5`（暖米灰），内嵌圆角阅读主画布 `#F9F8F5`，次级控件 `#E8E1DC`，炭墨正文 `#37352F`，次要文字 `#625E56` / `#928D84`，主强调色鼠尾草绿 `#5E8253`（柔和激活底色 `#E6EFE2` / 字色 `#3A5732`），左上角克制品牌胶囊 `Folio` 采用 `#EA556B`。
  - **可选主题 `light`（写味 · 浅白）**：主画布 `#FFFFFF`，外框 `#F5F5F3`，次级控件 `#E9E9E8`，主强调色 `#2E7FB8`（柔和激活底色 `#E2EFF8`）。
  - **不提供深色主题**。
- **CJK 排版细节**：启用 `text-wrap: balance`（标题）、`text-wrap: pretty`、`text-autospace: normal`、`text-spacing-trim: trim-start`（中文正文）、`font-variant-numeric: tabular-nums`（进度/计数/角标）；行内引用角标与前邻字、后随中文标点（如 `。` `；` `，`）必须包裹不可断行胶合容器（`white-space: nowrap`），严禁句号孤立换至行首。

### 2.4 书架首页（Home Tab）
- **紧凑封面比例（对齐 Koodo 尺度）**：封面网格采用约 `102–112px` 宽的紧凑卡片（`aspect-ratio: 3 / 4.1`），支持一键切换紧凑列表视图。
- **顶部操作区**：即时搜索框（书名/作者）、状态筛选分段（`全部` / `已总结` / `纯阅读`）、网格/列表切换、`导入 EPUB` 按钮（同时支持直接拖入 EPUB 文件到窗口导入）。
- **分组策略**：最多提供 1 层可选轻量分组（如 `精读` / `小说`），无分组数据时不占据空间。
- **状态指示**：右上角仅保留极简图标 + 状态小圆点（手机同步、思源笔记、设置）。

### 2.5 总结阅读主视图（最高频核心屏幕）
- **无框连续原子笔记流**：
  - **禁止给每条原子笔记画外框、独立卡片边框或独立底色块**。
  - 所有原子笔记在统一的 `#F9F8F5` / `#FFFFFF` 画布内连续顺排，5 级主题笔记之间用舒适留白与极淡水平分隔线（`1px solid rgba(55,53,47,0.08)`）分隔；6 级从属笔记仅用 `16px` 左缩进与 `2px` 柔和左竖线标识层级。
- **标题位置设置（`summaryTitlePosition`）**：
  - 仅提供 **2 个选项**：**`内容下方`（默认）** 与 **`内容上方`**（**不做隐藏标题功能**）。
  - 在「内容下方」模式：正文置顶进入无干扰阅读流；标题降级为 `12px` 中等字重次要色（`#928D84`），与右侧纯图标操作组组成安静的底行，读完正文后作为归纳锚点。
  - 在「内容上方」模式：标题置于正文上方（`14.5px` 加粗），便于扫读复习。
  - 在总结页顶部栏与「设置 → 外观与阅读」均可即时切换并持久化。
- **`【所属笔记】`（`topicLabel`）显示规则**：
  - **默认隐藏**（`showTopicLabel: false`），可在「设置 → 外观与阅读」中按需开启。
  - 底层数据结构始终保留 `topicLabel`，确保思源笔记一键入库、自动回填和检索正常工作。
- **必须完整保留的核心交互契约**：
  1. **行内引用角标**（`[1]`、`[2]`）按 `SummaryCitation.after` 精确插入对应句末；
  2. **引用显示开关**（顶部 Switch，状态持久化）；
  3. **点击行内引用 → 侧滑原文抽屉（Citation Peek Drawer）**：右侧平滑滑出约 `45%` 宽度抽屉，精准定位并高亮对应 `SourceBlock` 原句及前后上下文，不打断总结滚动位置；抽屉顶部提供「展开完整原文」按钮；点击遮罩或按 `Esc` 立即关闭；
  4. **纯图标笔记操作组**（复制、发送思源、问 AI）：常态低对比静默，悬停/键盘聚焦/当前绑聊时高亮；点击复制按钮同步触发思源自动回填并弹出底部轻量 Toast；已存在对话的笔记在「问 AI」图标右上角展示轻量计数徽标。
- **按需双侧栏**：
  - 左栏「章节目录」默认收起，点击目录按钮展开（支持宽屏固定），标示已总结/未总结状态，点击平滑滚动到对应章节；
  - 右栏「统一 AI 对话面板」默认收起，点击笔记「问 AI」或顶部「AI 对话」平滑展开（宽约 `380–420px`，支持拖拽调宽），形成「左总结 + 右 AI 对话」联动。

### 2.6 统一右侧 AI 对话面板
- **双作用域统一管理**：
  - **单卡专属会话（`scope: 'card'`）**：点击某条总结笔记的「问 AI」进入，自动携带该笔记 + 所在章节完整 `SourceBlock` 索引快照（参考 `koodo-reader/src/utils/aiReader/cardChat.ts`）；
  - **自由问答会话（`scope: 'chapter' | 'selection' | 'book'`）**：从顶部「AI 对话」或 EPUB 划词「问 AI」进入，结合当前章节/选中片段及本地 SQLite FTS5 原文片段检索回答；
  - 顶部下拉框支持在本书所有历史会话间切换与新建。
- **双引擎支持**：底部可切换 **Antigravity（标准 `agy.exe acp`）** 与 **Codex（App Server）**，并动态拉取可用模型与推理强度列表，支持流式输出与中断。
- **AI 回复中的行内引用**：支持解析 `sourceIds` 渲染可点击角标，点击同样打开 45% 原文抽屉，按 `Esc` 立刻回到对话。

### 2.7 总结生成面板（三通道平权，彻底移除 Codex 自动批量总结）
- 两步扁平单屏交互：
  1. **勾选章节**：展示全书逻辑章节列表及已总结/未总结状态，提供「全选未总结」快捷按钮，支持对已总结章节勾选重跑；
  2. **三通道平权执行**：
     - **Antigravity 单次对话**：选模型与推理强度，点击后创建任务工作目录（含 `SKILL.md`、`source.jsonl`、`schema.json`、`PROMPT.md`、`validate-result.cjs`、`MANIFEST.json`、`README.md`），通过标准 `agy.exe acp` 单次会话执行，面板实时展示批次进度与流式动态，支持随时停止，完成后自动严格校验并入库；
     - **Codex 单次对话**：同样单次会话派发（通过 Codex App Server），实时进度、可中断、跑完自动校验入库；
     - **Gemini 网页 Task ZIP**：一键打包导出任务 ZIP（含零依赖 Python 校验脚本 `validate_result.py` 与 `README.md`，参考 `koodo-reader/src/utils/aiReader/manualSummaryWebPack.ts`）、在资源管理器中定位文件、自动复制一行提示词到剪贴板；后台通过 `notify` 持续监听用户配置的下载目录，自动捕获匹配的结果 ZIP（如 `folio-results-task_xxx.zip` 或 `koodo-results-task_xxx.zip`），完成校验导入并推送前端通知；旁附「手动选择结果 ZIP」按钮。

### 2.8 EPUB 原文阅读视图
- 基于 **`foliate-js`**（注意使用子路径导入如 `foliate-js/view.js`）构建，与 Rust 端 `SourceBlock` 句子级索引对齐。
- 支持**连续滚动**与**分页模式（单栏 / 宽屏双栏）**自由切换。
- 右上角「排版」浮层固定包含 **5 项核心配置**：主题（糖 / 浅白）、字号、行高、页宽、中英文字体（宋体 / 无衬线）。
- 极简划词浮层：**高亮**（点击高亮可删除）、**复制**、**问 AI**（带选中原句打开右侧 AI 对话栏）。

### 2.9 设置弹窗（仅 5 个分类）与快捷键（仅 2 个）
- **设置弹窗 5 标签**：`外观与阅读`、`AI 通道`、`思源笔记`、`手机同步`、`旧库迁移`。
- **全局快捷键严格仅保留 2 个**（输入框聚焦时自动让路）：
  - `Ctrl+F`：打开当前视图检索条（总结页搜原子笔记 FTS5 / EPUB 页搜原书 FTS5）；
  - `Esc`：严格按层次逐级关闭浮层（`检索条 → 原文引用抽屉 → 排版浮层 → 设置弹窗 → 右侧 AI 对话栏`）。

### 2.10 外围生态集成与旧库只读迁移
- **思源笔记集成**（参考 `koodo-reader/src/utils/aiReader/siyuanNotes.ts`、`siyuanBackfill.ts`）：
  - 配置本地服务地址（默认 `http://127.0.0.1:6806`）与 Token；
  - 单条笔记一键发送思源：按 `topicLabel`（`【所属笔记】`）匹配或新建文档，写入五级标题并关联书籍数据库（多候选冲突时弹出选择框）；
  - 复制笔记时自动触发思源回填监听（可在设置中开关）。
- **手机卡片同步（坚果云 WebDAV）**（参考 `koodo-reader/src/utils/aiReader/mobileExport.ts`、`scripts/mobile-cards/webdav.cjs`、`scripts/mobile-cards/sync.cjs`）：
  - 必须 **100% 兼容现有 Android APK** 的 `MobileSnapshotV1` 结构、`library-v2.json` 清单、不可变对象 `PUT + MOVE` 上传以及 `/AI阅读卡片/progress/` 进度同步协议；
  - 坚果云专用密码必须使用 **Windows DPAPI** 加密落盘，绝不明文写入 SQLite、配置文件或日志。
- **旧 Koodo 严格只读增量迁移**（参考 `koodo-reader/scripts/mobile-cards/library.cjs`、`src/utils/aiReader/storage.ts`）：
  - 自动探测 `Koodo AI Reader` 数据目录（支持自定义存储目录），也允许手动选目录；
  - 读取 `books.db` 前先拷贝主文件及 `-wal`/`-shm` 到隔离临时目录再只读打开，**绝对禁止直接连接或写入 Koodo 生产数据库及原文件**；
  - 过滤 `deletedBooks`，仅导入 EPUB 书籍，一并迁入已有 `sourceBlocks`、已提交章节总结、单卡对话历史（`card-chats`）、思源绑定及阅读进度；
  - 通过 `migration_records` 表保证幂等，支持过渡期内重复增量导入新书与新总结。

---

## 3. 安全与合规红线（全部 Worker 必须严格遵守）

1. **反重力（Antigravity）红线**：
   - **严禁触碰反重力 OAuth**：禁止读取、提取、刷新或转发反重力 OAuth 令牌、`acp_token.json` 或系统凭据库凭据；禁止拉起 `agy acp --login` 或拦截登录链接；禁止直连 `cloudcode-pa.googleapis.com` / `daily-cloudcode-pa.googleapis.com` 或挂载第三方反代。
   - **严禁调用 `agy -p` / `agy.exe -p`**：在 Rust 代码、前端代码、构建脚本、测试或后台任务中一律禁止出现 `agy -p`。
   - **唯一合法接入方式**：仅在用户**人工点击触发**时，通过官方标准公开协议 `agy.exe acp`（参考 `koodo-reader/src/utils/codex/main/agyAcpClient.js`）进行交互式问答或单次手动总结派发。
2. **沙箱与路径安全**：AI 会话工作目录必须校验 `.ai-reader-workspace`（及手动任务目录的 `MANIFEST.json`）与真实路径 containment，防止路径穿越；WebDAV 路径严格校验 origin 与根目录前缀；所有日志自动脱敏 Token/密码。
3. **绝对隔离旧项目**：阶段 2 所有代码改动仅限当前仓库，严禁修改旧版 `koodo-reader` 源码目录或 `%APPDATA%\Koodo AI Reader` 下的任何文件。

---

## 4. 已冻结的阶段 1 契约文件（所有 Worker 共享唯一真相）

- 数据库 Schema：`src-tauri/migrations/0001_init.sql`（SQLite WAL + FTS5）
- 前端领域与 IPC 契约：`src/contracts/domain.ts`、`src/contracts/ipc.ts`、`src/contracts/validation.ts`
- Rust 对应 Serde 模型：`src-tauri/src/contracts.rs`
- 设计 Token 与排版基线：`src/styles/tokens.css`
- 视觉交互高保真原型：`docs/prototype.html`
- 前端全局状态机：`src/stores/appStore.ts`

> 如确需扩展 IPC 命令或字段，必须由 Coordinator 统一协调同步更新 `src/contracts/*` 与 `src-tauri/src/contracts.rs`，不得单边私改。

---

## 5. 阶段 2 Swarm 分工与文件归属（零冲突拆分）

建议在 Swarm 中拆分为 **5 个角色**（作者类 Worker 使用独立 `share` 工作区，验收类 Worker 可 `inherit` 只读或独立构建校验）：

| Worker 名称 | 负责目录 / 文件归属 | 核心交付 | 参考来源（只读） |
| :--- | :--- | :--- | :--- |
| **`storage-epub`** | `src-tauri/src/db/*`<br>`src-tauri/src/epub/*`<br>`src-tauri/src/migration/*` | SQLite WAL + FTS5 全量 CRUD；EPUB 元数据/封面提取与章节/句子级 `SourceBlock` 索引器；引用定位 `book_peek_citation`；旧 Koodo 严格只读增量迁移器及完整单测 | `koodo-reader/src/utils/aiReader/sourceIndex.ts`<br>`koodo-reader/scripts/mobile-cards/library.cjs`<br>`koodo-reader/src/utils/aiReader/storage.ts` |
| **`ai-engine`** | `src-tauri/src/ai/*` | 标准 `agy.exe acp` 客户端（严守安全红线）；Codex App Server 客户端；单次总结任务包生成/校验/流式事件推送；单卡与自由 AI 对话会话；Gemini 网页 Task ZIP 导出（含 Python 校验脚本）与 `notify` 下载目录自动监听导入 | `koodo-reader/src/utils/codex/main/agyAcpClient.js`<br>`koodo-reader/src/utils/codex/main/appServerClient.js`<br>`koodo-reader/src/utils/aiReader/manualSummary*.ts`<br>`koodo-reader/src/utils/aiReader/cardChat.ts` |
| **`sync-bridge`** | `src-tauri/src/sync/*` | 思源笔记 HTTP 集成（建文/追加/数据库绑定/多候选返回）与复制自动回填；坚果云 WebDAV 手机卡片同步（Windows DPAPI 加密凭证 + 100% 兼容现有 Android `MobileSnapshotV1` 与 `library-v2.json`） | `koodo-reader/src/utils/aiReader/siyuanNotes.ts`<br>`koodo-reader/src/utils/aiReader/siyuanBackfill.ts`<br>`koodo-reader/src/utils/aiReader/mobileExport.ts`<br>`koodo-reader/scripts/mobile-cards/webdav.cjs` |
| **`frontend-ui`** | `src/modules/**/*`<br>`src/App.tsx`<br>`src/components/**/*` | 按 `docs/prototype.html` 与 `tokens.css` 1:1 实现全部写味界面：紧凑书架（网格/列表、拖入导入）、无框总结阅读流（标题在下/在上、默认隐藏【所属笔记】、行内引用胶合不孤立标点、45% 侧滑原文抽屉）、统一右侧 AI 对话栏、`foliate-js` EPUB 阅读器与 5 项排版浮层、三通道平权总结面板、5 标签设置弹窗 | `folio-reader/docs/prototype.html`<br>`folio-reader/src/styles/tokens.css`<br>`folio-reader/src/contracts/ipc.ts` |
| **`qa-verifier`** | 集成组装 `src-tauri/src/lib.rs` 核验 + 全量测试与回归脚本 | 核对前后端 IPC 1:1 绑定；执行 `cargo test`、`vitest run`、`tsc --noEmit`、`vite build`、`tauri build`；验证旧 Koodo 只读迁移不改动源目录、行内引用开关/跳转/无孤立句号、安全红线静态扫描（零 `agy -p` / 零 OAuth 读取）、隔离数据启动与冷启动耗时实测 | `folio-reader/PRD_AND_SWARM_SPEC.md` |

---

## 6. 阶段 2 验收门禁（全部满足方可视为完成）

1. **编译与测试全绿**：`npm run typecheck`、`npm run test`、`npm run build`、`cargo test` 与 Tauri 桌面端构建全部 0 错误。
2. **契约与交互零缺失**：
   - 写味「糖 / 浅白」配色完整一致，无深色模式，原子笔记完全无外框；
   - 标题位置仅「内容下方（默认）/ 内容上方」，`【所属笔记】` 默认隐藏且设置可开关；
   - 书架为紧凑 Koodo 比例；
   - 行内引用开关、点击引用滑出 45% 原文抽屉精准高亮、纯图标复制（触发思源回填）全部实测可用；
   - 快捷键严格仅响应 `Ctrl+F` 与逐层 `Esc`。
3. **三通道与双引擎实测通过**：Antigravity（标准 `agy.exe acp`）、Codex（App Server）单次总结与对话均通；Gemini 网页 Task ZIP 导出 + 提示词复制 + 监听目录自动校验导入跑通。
4. **生态兼容与迁移安全**：手机同步产出严格通过 `MobileSnapshotV1` 契约测试；旧 Koodo 迁移测试在隔离副本上验证全部数据无损迁入且原目录零修改。
5. **安全红线静态审计 0 违规**：全仓检索无 `agy -p`、无 `acp_token.json` / OAuth 访问、无明文密码落盘、未修改旧版 `koodo-reader` 数据。
