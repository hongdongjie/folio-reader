# Folio

Folio 是一款面向 **EPUB 精读与 AI 伴读** 的原生轻量阅读器，包含 **Windows 桌面端（Tauri v2 + Rust + React）**、**命令行工具（`folio-cli`）** 与 **Android 手机端（零 Gradle 原生 Java 轻壳 + WebView 前端）**。

## 核心特性

- **EPUB 精读与 Markdown 导入**
  - 采用 `foliate-js` 渲染引擎与 Rust 句子级索引器，支持连续滚动、分页浏览、目录导航、三色划词高亮与本地 SQLite FTS5 全文检索。
  - 支持直接导入 `.epub` 以及本地 `.md` / `.markdown` 文档（自动内联本地图片、LaTeX 公式与表格并编译为标准 EPUB 3）。
  - 随桌面版提供 `folio-cli`，支持命令行静默导入、书库检索与拉起主窗口打开指定书籍。
- **结构化总结与句子级原文溯源**
  - 支持连续文档流与单卡专注阅读两种模式，支持按需显隐卡片标题、标题位置切换及行内引用角标。
  - 每条总结支持精确到原句的行内引用角标，点击后从侧边（桌面端）或底部（手机端）滑出原文抽屉并高亮对应原句，随时跳转回原书位置。
  - 桌面端内置三通道总结生成流程：Antigravity（官方标准 `agy.exe acp`）、Codex（App Server）以及可离线导出的 Gemini 网页 Task ZIP 工作流。
- **AI 伴读对话**
  - 桌面端支持单卡深读、划词提问、章节伴读与全书对话，回复中可直接附带可点击的原文引用角标。
  - 手机端支持只读浏览桌面同步过来的历史对话，并可通过用户自配的 OpenAI 兼容接口或 Google Gemini 官方接口发起单卡、划词与当前章实时流式对话。
- **写味（Savor）视觉与中文排版**
  - 参考思源写味（Savor）配色体系，提供「写味·糖」「写味·浅白」主题（Android 端额外提供「写味·墨」夜间深色主题及跟随系统）。
  - 针对中文阅读优化标点挤压、行内引用防断行胶合、等宽数字与阅读留白。
- **跨端同步与思源笔记集成**
  - 支持通用 S3 兼容对象存储（七牛云 Kodo、Cloudflare R2、阿里云 OSS、MinIO、AWS S3 等）与坚果云 WebDAV，双向同步书籍、总结卡片、阅读进度、高亮标注、书架分组与思源绑定，并支持 ETag 条件跳过与断点续传缓存。
  - 支持将单条总结卡片一键发送到思源笔记（桌面端与手机端均支持），自动匹配或新建主题文档、处理重名候选并关联书籍属性视图数据库。

## 目录结构

```text
folio-reader/
├── src/                  # 桌面端 React 19 + TypeScript 前端
├── src-tauri/            # Tauri v2 Rust 后端（SQLite FTS5、EPUB/Markdown、AI、同步、folio-cli）
├── mobile/
│   ├── shared/           # 跨端共享同步协议与数据合并逻辑
│   ├── web/              # 手机端 React + Vite 前端
│   ├── android/          # Android 零 Gradle 原生 Java 轻壳与安全桥接层
│   └── tests/            # 移动端协议与 UI 回归测试
├── scripts/              # 桌面部署、Android APK 构建与校验脚本
└── docs/                 # 架构原型与设计参考
```

## 技术栈

| 模块 | 技术选型 |
| :--- | :--- |
| 桌面运行时 | Tauri v2（Rust + Windows WebView2） |
| 数据存储 | SQLite（`rusqlite` WAL 模式 + FTS5 全文检索） |
| 桌面与移动前端 | React 19、TypeScript、Vite 6、Tailwind CSS v4、Zustand |
| EPUB 渲染与公式 | `foliate-js`、`marked`、`dompurify`、`katex`、`latex2mathml` |
| Android 原生壳 | 纯 Java + Android WebView + OkHttp + Android Keystore（零 Gradle） |

## 本地开发与构建

### 环境要求

- Node.js 22+
- Rust 工具链（含 `cargo`）与 Windows MSVC Build Tools（用于桌面端编译）
- Android 端构建需要 JDK 17+（或 Android Studio JBR）及 Android SDK（`build-tools` 与对应 `platforms`）

### 安装依赖

```bash
npm install
```

### 桌面端

```bash
# 前端开发预览
npm run dev

# 启动 Tauri 桌面开发模式
npm run tauri dev

# 类型检查与前端单测
npm run typecheck && npm test

# Rust 后端测试
cargo test --manifest-path src-tauri/Cargo.toml

# 构建桌面正式版（包含 Folio 主程序与 folio-cli）
npm run build:desktop
```

### Android 手机端

通过环境变量 `ANDROID_HOME`（或 `ANDROID_SDK_ROOT`）和 `FOLIO_JAVA_HOME`（或 `JAVA_HOME`）指定本机工具链，也可在默认路径下自动探测：

```bash
# 移动端类型检查与测试
npm run mobile:typecheck && npm run mobile:test

# 构建移动端 Web 资源
npm run mobile:build:web

# 编译并签名输出 Android APK（签名密钥自动生成于仓库外部目录）
npm run mobile:android
```

构建完成后，签名 APK 会输出到 `dist/mobile/Folio-Mobile-<version>.apk`。

## 安全与凭据存储

- 桌面端同步凭据与思源 Token 使用 Windows DPAPI 加密存储，日志自动脱敏。
- Android 端 WebDAV/S3 密钥、思源 Token 与 AI API Key 统一使用 Android Keystore（AES-256-GCM）加密存储，不向 WebView 暴露明文密钥。
- Android APK 签名密钥存放在仓库外部的用户本地应用数据目录中，不会进入 Git 仓库。
- 桌面端 AI 能力仅通过官方公开标准协议（`agy.exe acp` 与 Codex App Server）由用户主动触发调用。

## 致谢

- [foliate-js](https://github.com/johnfactotum/foliate-js) — 优秀的现代电子书渲染内核
- [Tauri](https://tauri.app/) — 轻量安全的跨平台桌面应用框架
- [Savor（写味）](https://github.com/royc01/notion-theme) — 温润克制的视觉配色灵感来源

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
