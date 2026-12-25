# Folio — 架构与冻结契约（Phase 1 基线）

`Folio` 是面向 **纯 EPUB 精读与 AI 伴读** 从零构建的轻量桌面阅读器，与旧版 Koodo Reader 完全隔离。

## 1. 已锁定的产品与交互边界

- **格式范围**：纯 EPUB（剔除 PDF / MOBI / AZW3 / 漫画 / OCR / TTS / 多云盘 / 多语言 i18n）。
- **窗口与入口**：单窗口多标签页（书架固定为首页标签，可同时打开多本书）；每本书记忆上次关闭时的视图（总结视图或 EPUB 原文视图）；未总结书籍首次打开进入简洁的「章节选择与总结生成页」，右上角一键切到 EPUB 原文。
- **主工作区（总结阅读）**：默认居中文档流阅读（约 720–780px 宽）；左栏章节目录可收放/固定；右栏为统一 AI 对话面板（按需展开，可调宽），同时承载单卡专属对话与章节/划词自由对话；点击行内引用角标 `[1]` 从右侧平滑滑出 45% 宽度原文抽屉并精准高亮对应原句，`Esc` 秒收。
- **视觉与主题**：采用思源 **写味（Savor / `royc01/notion-theme`）** 主题色彩体系——默认**写味·糖（Sugar：`#F9F8F5` 主画布 + `#F0ECE5` 暖米灰外框 + `#E8E1DC` 柔和控件 + `#37352F` 炭墨 + 雅致鼠尾草绿强调）**，附带**写味·浅白（Light：`#FFFFFF` + `#F5F5F3`）**切换（无深色主题）；原生全中文界面；书架采用类似 Koodo 的紧凑封面比例（约 `102–112px` 宽）；总结阅读页支持**无外框连续文档流（默认）**与**单卡专注阅读**双模式全局切换（`summaryViewMode`），文档流靠留白与极淡分隔线分段、6 级子要点用细左竖线缩进，单卡模式以写味居中独立卡片容器呈现全书连续队列并与每本书 `summaryAnchor` 双向对齐。
- **卡片标题与【所属笔记】显示规则**：在「外观与阅读」设置提供全局 `showSummaryTitle`（默认开启，同时作用于文档流与单卡模式；关闭后隐藏总结页顶部标题位置切换并在无标签文档流中折叠空元信息栏），开启时保留 `summaryTitlePosition` 二态切换（**`内容下方`（默认） / `内容上方`**）；**`【所属笔记】`（`topicLabel`）默认隐藏**（仅数据层保留供思源导出与检索，可在设置中按需开启 `showTopicLabel`）。
- **总结生成（三通道平权）**：去掉 Codex 自动批量循环总结，保留三通道平权的单步面板：
  1. **Antigravity 单次对话**（严格仅通过官方标准 `agy.exe acp`，人工点击触发，实时进度、可中断、自动校验入库）
  2. **Codex 单次对话**（通过 Codex App Server，同上）
  3. **Gemini 网页 Task ZIP**（一键导出 ZIP + 定位文件 + 复制一行提示词 + 监听下载目录自动校验导入结果 ZIP）
- **快捷键**：全局仅保留 `Ctrl+F`（当前总结/当前书检索）与 `Esc`（逐层关闭浮层：检索条 → 原文引用抽屉 → 弹窗 → 右侧对话栏）；总结页无阻塞浮层且焦点不在输入框时，局部响应 `Tab` 开关行内引用角标；处于单卡模式时额外局部响应 `A` / `D`、`←` / `→`（及 `PageUp` / `PageDown`）切卡，`↑` / `↓`、`Space` 与滚轮保留给卡片内部滚动。
- **保留的生态能力**：思源笔记（单卡发送 + 复制自动回填）、坚果云 WebDAV 手机卡片同步（100% 兼容现有 Android 端 `MobileSnapshot` v1 与 `library-v2.json` 协议）、旧 Koodo 书库严格只读增量迁移。

## 2. 安全红线（不可违反）

- **反重力（Antigravity）合规边界**：
  - 严禁读取、提取、复制、刷新或转发反重力 OAuth 令牌、`acp_token.json` 或系统凭据库凭据；严禁拉起 `agy acp --login` 拦截授权链接；严禁修改/绕过官方 `agy` 运行时、直连 Google 内部接口、改装为纯模型反代或将电脑端 `agy.exe acp` 暴露成网络服务；严禁多人共享或池化个人订阅。
  - Google 最新条款（`https://antigravity.google/terms`）已明确允许运行未修改官方 `agy.exe` 的公开接口（含 `agy.exe acp` 与 `agy -p` 无头模式）。Folio 应用内交互功能由用户触发并通过标准 `agy.exe acp` 协议在受限任务工作目录内执行；个人脚本或低频任务如需调用 `agy -p`，须控制频率并避免高频轮询或并发刷量。
- **旧库迁移红线**：对 `Koodo AI Reader` 生产目录及其 `books.db` 严格只读（先拷贝隔离副本再读取），严禁修改或删除旧数据。

## 3. 技术栈与目录分层

| 层级 | 选型 | 职责 |
| :--- | :--- | :--- |
| 桌面运行时 | Tauri v2（Rust + Windows WebView2） | `<0.5s` 冷启动、低内存、本地安全文件与子进程宿主 |
| 存储与检索 | Rust `rusqlite`（WAL + FTS5） | 单库统一管理书库、块级索引、总结、对话、高亮、绑定与迁移状态 |
| EPUB 内核 | `foliate-js`（渲染）+ Rust 索引器 | 单一真相 `SourceBlock` 句子级 ID 直接绑定渲染 DOM 与引用跳转 |
| 前端框架 | React 19 + TypeScript + Vite 6 + Tailwind CSS v4 + Zustand | 极轻按需拆包，Editorial Minimal 原生中文工作台 |

## 4. 冻结契约（Phase 2 Swarm 必须严格遵守）

所有前后端模块只能依赖以下冻结文件，不得私自破坏字段名与序列化格式：
- SQLite Schema：`src-tauri/migrations/0001_init.sql`
- TypeScript 领域与 IPC 契约：`src/contracts/domain.ts`、`src/contracts/ipc.ts`、`src/contracts/validation.ts`
- Rust 对应模型：`src-tauri/src/contracts.rs`
- 设计 Token 与排版开关：`src/styles/tokens.css`

## 5. Phase 2 Swarm 并行分工建议

1. **Worker `storage-epub`**：实现 `src-tauri/src/db/`、`src-tauri/src/epub/`、`src-tauri/src/migration/`（SQLite CRUD + FTS5、EPUB 解析与句子级 `SourceBlock` 索引、旧 Koodo 只读增量迁移）。
2. **Worker `ai-engine`**：实现 `src-tauri/src/ai/`（标准 `agy.exe acp` 客户端、Codex App Server 客户端、单次总结任务包生成/校验/流式事件、Gemini 网页 Task ZIP 导出与下载目录监听）。
3. **Worker `sync-bridge`**：实现 `src-tauri/src/sync/`（思源笔记 HTTP 集成与复制自动回填监听、坚果云 WebDAV + Windows DPAPI 手机卡片同步，确保 `MobileSnapshot` 字节级兼容现有 Android APK）。
4. **Worker `frontend-ui`**：实现 `src/modules/*`（书架、总结流、统一右侧 AI 面板、`foliate-js` 原文与 45% 引用侧滑抽屉、三通道总结面板、5 标签设置弹窗）。
5. **Worker `qa-verifier`**：编写单元/集成测试、旧库只读迁移校验、行内引用跳转与开关回归、冷启动测速与安全边界静态检查。
