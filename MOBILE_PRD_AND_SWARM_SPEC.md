# Folio Mobile — 手机版需求规格、冻结契约与 Swarm 开发手册

> 本文档是 **Folio Android 手机版（`local.folio.mobile`）** 及 **桌面端 Folio 自动同步升级** 的唯一需求真相与 Swarm 并行实施蓝图。面向在 Antigravity `/swarm` 模式下由 Coordinator 与 5 个职责隔离的 Worker 协作完成全量开发、验证与真机交付。

---

## 1. 项目定位、目录边界与本机工具链

- **开发源码仓库**：当前仓库根目录
  - **桌面端代码**：`src/`、`src-tauri/`
  - **手机端代码（本次新增）**：`mobile/`
    - `mobile/shared/`：跨端共享同步协议类型、合并逻辑与 Native Bridge 契约
    - `mobile/android/`：Android 原生 Java 轻壳（`MainActivity.java`、Keystore 加密、OkHttp 代理、资源与清单）
    - `mobile/web/`：手机版 React 19 + TypeScript + Vite 6 + Tailwind CSS v4 前端
    - `mobile/tests/`：移动端前端单测、协议合并测试与自动化 UI 验收测试
  - **打包与校验脚本**：`scripts/build-mobile-android.mjs`、`scripts/verify-android-package.mjs`
- **历史参考仓库（严格只读，严禁修改任何文件）**：旧版 `koodo-reader` 仓库
  - 可只读参考其零 Gradle Android 打包链（`scripts/build-mobile-android.cjs`、`scripts/verify-android-package.cjs`、`mobile/android/MainActivity.java`、`mobile/android/dependencies.json`）及同步协议边界（`src/utils/mobileSync/protocol.js`、`public/mobile-cards/sync-client.js`）。
- **二进制安装目录与签名密钥**：
  - 桌面端发布目录仅在走完 `AGENTS.md` 发版流程后由 `scripts/deploy-folio-d.ps1` 更新，禁止手工覆盖。
  - **Android 签名密钥严格存放在仓库外部**：`%LOCALAPPDATA%\Folio\mobile-signing\folio-mobile.p12` 及同目录随机口令文件 `folio-mobile.pass`，严禁提交进 Git 仓库。
- **编译环境要求**：
  - JDK：JDK 17+ 或 Android Studio JBR（`javac`、`java`、`keytool`，可通过 `FOLIO_JAVA_HOME` 或 `JAVA_HOME` 指定）
  - Android SDK：可通过 `ANDROID_HOME` / `ANDROID_SDK_ROOT` 指定，默认读取 `%LOCALAPPDATA%\Android\Sdk`
    - `build-tools`（`aapt2`、`lib/d8.jar`、`zipalign`、`lib/apksigner.jar`）
    - `platforms/android-*/android.jar`
    - `platform-tools/adb`、`emulator/emulator`
  - Rust / Node：`cargo` / `rustc`、`node` / `npm`
  - 说明：手机端采用 **零 Gradle 原生 Java 轻壳 + Vite 移动端 Web 前端**，不依赖 Android NDK / Gradle。

---

## 2. 已锁定的产品需求与交互规格

### 2.1 应用身份与安装共存
- **应用名称**：`Folio`
- **Android 包名**：`local.folio.mobile`（`minSdkVersion = 26`，`targetSdkVersion = 35`）
- **与旧版「随读」并行共存**：独立于旧 Koodo 手机端 `local.koodo.mobile`，支持在手机上并行安装对照，互不覆盖。
- **目标语言**：原生全中文界面，不引入 i18n 抽象层。

### 2.2 视觉体系与主题（写味 / Savor + 手机夜间深色）
- **延续桌面 Folio 的写味（Savor）设计语言**（复用 `src/styles/tokens.css` 色彩、圆角、CJK 排版与动效曲线）：
  1. **`sugar`（写味 · 糖，默认）**：主画布 `#F9F8F5`、外框 `#F0ECE5`、次级控件 `#E8E1DC`、炭墨正文 `#37352F`、鼠尾草绿强调 `#5E8253`（柔和底色 `#E6EFE2`）。
  2. **`light`（写味 · 浅白）**：主画布 `#FFFFFF`、外框 `#F5F5F3`、蓝色强调 `#2E7FB8`（柔和底色 `#E2EFF8`）。
  3. **`dark`（写味 · 墨，手机夜间阅读专属）**：低对比暖炭底色（画布 `#1C1B19`、外框 `#151412`、表面 `#262421`、柔和文字 `#E6E2DA` / `#A8A29A`、低饱和鼠尾草绿强调 `#7BA36F`），避免刺眼纯黑纯白。
  4. **跟随系统（`system`）**：浅色系统下自动映射为 `sugar`，深色系统下自动映射为 `dark`（可在外观设置显式固定为 `system` / `sugar` / `light` / `dark`）。
- **原生系统栏与安全区适配（重点针对 Android 16 / HyperOS 3）**：
  - 原生层将 `systemBars`、`displayCutout` 与 `ime`（软键盘）的 `WindowInsets` 正确应用到 WebView 容器，确保顶部状态栏、底部手势条与固定底部栏绝不重叠；
  - 切换明暗主题时同步通知原生层更新窗口背景色及状态栏/导航栏图标深浅色；
  - 禁止页面级 `scroll-padding-top` 与吸顶栏冲突，杜绝点击顶部控件时页面异常跳动。

### 2.3 书架（Bookshelf）
- **顶部栏**：应用标识「Folio」、搜索按钮（展开实时书名/作者过滤框）、同步状态指示与一键同步按钮、设置按钮。
- **分组标签栏**：横向可滚动写味胶囊栏——`全部分组`、所有自定义分组（如 `精读`、`小说`）、分隔线、`已完结`（附完结本数）。
- **继续阅读区**：顶部展示最近阅读的一本书横卡（封面、书名、作者、当前进度条、上次视图标签「总结 / 原文」、点击直达上次位置）。
- **图书列表区**：
  - 默认 **手机三列紧凑书封网格**（保留写味紧凑封面比例），支持一键切换紧凑列表视图；
  - 排序方式：`最近阅读`（默认）、`书名`、`作者`、`最近加入`；
  - 长按图书卡片或点击更多图标弹出底部操作菜单：`阅读总结卡片`、`阅读 EPUB 原文`、`设置分组`（选择已有分组或新建分组）、`标记为完结 / 取消完结`。
- **书籍来源与元数据**：书籍统一由桌面端 Folio 通过坚果云同步下发（手机端不提供本地导入 EPUB）；封面与作者首次加载时从离线 EPUB 内本地解析并缓存到 IndexedDB。

### 2.4 总结阅读页（仅单卡专注阅读模式）
- **唯一模式为「单卡专注阅读」**：不做连续文档流，不展示文档流/单卡切换控件。
- **卡片排版与元信息规则**：
  - **标题固定显示在内容上方**（不提供「标题在下 / 在上」切换）；
  - 在排版设置中保留 `showSummaryTitle`（显示原子笔记标题，默认开启）与 `showTopicLabel`（显示 `【所属笔记】` 标签，**默认隐藏**）；
  - 6 级子要点卡片在卡片头部面包屑中展示所属 5 级母卡标题（可点击跳回母卡）或「子要点」徽标；
  - 保留桌面端 CJK 排版细节与行内引用角标防断行胶合（`<前邻字>[1]。` 绝不让句号孤立换至行首）。
- **单卡导航与交互**：
  - 支持 **左右滑动手势切卡**（纵向滚动正文不误触水平翻卡）+ 底部固定翻页栏（上一张、本章第 `x / y` 张、下一张）+ 全书单卡进度条；
  - 顶部栏包含：返回书架、章节目录按钮、当前章标题、书内检索按钮、行内引用开关、`原文` 快捷切换按钮、更多/排版按钮；
  - **行内引用角标 `[1]` 弹出底部抽屉（Bottom Sheet）**：点击 `[1]` 从底部平滑弹出约 `65%` 屏高的原文抽屉，精准高亮对应 `SourceBlock` 原句及前后上下文，不丢失当前单卡位置；抽屉顶部提供「在原书中打开」按钮（直接定位至完整 EPUB 对应位置）与关闭按钮（Android 返回键优先收起抽屉）。
  - **卡片操作栏**：
    1. **纯复制 Markdown**：将标题与正文复制到系统剪贴板并弹出轻量 Toast（不运行后台轮询自动回填）；
    2. **一键发送到思源笔记**：完整复刻桌面端逻辑（见 2.6）；
    3. **单卡问 AI**：打开该卡片专属 AI 对话抽屉，图标右上角展示已有对话计数徽标（包含桌面同步过来的历史对话与手机本地对话）。
- **书内检索**：支持搜索当前书的总结卡片与原文索引，展示命中摘要，点击直达对应卡片或原文位置并短暂闪烁高亮。

### 2.5 EPUB 原文阅读页（`foliate-js`）
- **渲染内核**：直接复用桌面端同款 **`foliate-js`**（从 IndexedDB 读取离线 EPUB Blob 渲染），确保排版一致性与 CFI 坐标双端互通。
- **双阅读布局**：
  - `scroll`（上下滚动）：自然纵向滑动，章节末尾提供上/下一章导航；
  - `paginated`（单页左右翻页）：支持左右滑动翻页，以及点按屏幕左 28%（上一页）/ 右 28%（下一页）/ 中间 44%（显隐顶部与底部工具栏）。
- **排版设置抽屉**：字号（14–26px）、行高（1.4–2.3）、字体（宋体 / 无衬线）、主题（跟随系统 / 写味·糖 / 写味·浅白 / 写味·墨）、阅读方式（上下滚动 / 左右翻页）、以及总结卡片的标题显示与【所属笔记】显示开关。
- **目录与进度**：底部工具栏提供章节目录抽屉、全书进度滑块、切换回「总结卡片」、书内检索、章节 AI 伴读入口。
- **轻量化原文高亮与划词**：
  - 长按选词弹出轻量悬浮菜单：**三色高亮（`amber` / `sage` / `sky`）**、**复制**、**问 AI**（携带选中原句打开 `selection` 作用域对话）；
  - 点击已有高亮弹出浮层：切换颜色或删除高亮；
  - 所有高亮均按 CFI 持久化并参与双向同步。

### 2.6 手机端思源笔记一键导入
- **直连手机本机思源内核（无需电脑开机）**：
  - 默认服务地址为 **`http://127.0.0.1:6806`**（安卓版思源笔记内置 Go 内核），同时在设置页允许用户修改为局域网电脑思源或自建 HTTPS 思源地址；
  - API Token（取自思源「设置 → 关于」）通过 Android Keystore 加密存储，支持「保存并测试连接」。
- **完整复刻桌面端 `siyuan.rs` 单卡发送逻辑**：
  1. 提取 `topicLabel`（或标题内 `【...】` 后缀）与 `cleanTitle`，对超长单段正文做保守分段并封装为 `##### 标题` Markdown；
  2. 查询思源打开的笔记本与按 `topic` 匹配的文档（精确标题优先于别名，优先匹配书籍绑定笔记本）；
  3. 完整支持 4 种结果状态：
     - `created`：新建主题文档并写入；
     - `appended`：追加写入唯一匹配的已有主题文档；
     - `duplicate`：目标文档已存在同标题 H5 块时避免重复写入；
     - `ambiguous`：存在多个同名候选文档时弹出「选择目标思源文档」弹窗（支持选已有文档或强制新建）；
  4. **自动关联书籍数据库（`avID`）**：优先使用双向同步或本地缓存的 `siyuanBindings`，缺失时自动按书名检索思源属性视图数据库并调用 `/api/av/addAttributeViewBlocks` 关联新块，同时缓存 `topicMemory`；
  5. **一键跳转思源**：写入成功后底部 Toast 提供「跳转思源」按钮，通过 `siyuan://blocks/<blockId>` 直接唤起手机思源并定位到新块。
- **安卓后台冻结兜底体验**：
  - 当请求本机 `127.0.0.1:6806` 发生连接拒绝或超时（常见于 HyperOS 后台冻结思源进程）时，弹出清晰引导条：**「未能连接手机思源笔记，请先唤醒思源后再试」**，并提供一键 **「唤起思源」** 按钮（调用原生 Intent 拉起 `org.b3log.siyuan`）与 **「重试发送」** 按钮。

### 2.7 手机端 AI 对话（只读同步桌面历史 + 手机标准 API 实时问答）
- **严格隔离原则**：
  - 手机端 **不接触** Antigravity OAuth 或桌面 `agy.exe acp` / `codex`；
  - 仅调用用户自行配置的标准公开 HTTP API（经 Android 原生 `OkHttp` 层直连并流式回传）。
- **支持的两种标准协议**：
  1. **OpenAI 兼容接口**：自定义 `Base URL`（默认 `https://api.openai.com/v1`）、`API Key`（Keystore 加密）、模型名（常用预设 + 自定义手填），调用 `<baseUrl>/chat/completions`（`stream: true`）；
  2. **Google Gemini 官方原生接口**：`API Key`（Keystore 加密，通过 `x-goog-api-key` 请求头传递，禁止拼入 URL 查询参数）、模型名（如 `gemini-2.5-flash`、`gemini-2.5-pro` 或手填），调用 `https://generativelanguage.googleapis.com/v1beta/models/<model>:streamGenerateContent?alt=sse`。
  - 设置页提供「测试连接」按钮；**未配置 API Key 时自动退化为只读模式**（仍可完整浏览桌面端同步过来的历史对话，输入框提示「在设置中配置 AI 接口后可发起新提问」）。
- **新建对话仅保留 3 个精准作用域（不做整本全书提问）**：
  1. **`card`（单卡深读）**：注入当前卡片标题/正文 + 该卡片引用的原文 `SourceBlock` 列表；
  2. **`selection`（原文划词问 AI）**：注入选中原句 + 所在章节上下相邻段落文本；
  3. **`chapter`（当前章伴读）**：注入当前章已总结卡片（无总结时截取当前章 EPUB 文本，带合理字符上限保护 Token）。
  - 说明：桌面端同步过来的历史对话若包含 `book` 作用域，手机端在会话切换列表中仍允许**只读查看**，但手机端「新建对话」入口不提供全书提问。
- **对话交互与原文引用**：
  - 以约 `85%` 屏高的底部抽屉/全屏会话层承载，顶部可切换本书历史会话（清晰标识「电脑历史」与「本机对话」）；
  - 支持流式逐字渲染、一键停止生成（取消原生 OkHttp 请求）；
  - 系统提示词指导模型在引用注入的原文片段时使用 `[说明](#book-source-<sourceId>)` 链接格式，前端将其渲染为可点击角标，点击直接弹出底部原文引用抽屉；
  - **手机新产生的 AI 对话仅保存在手机本地 IndexedDB，不回传同步到电脑**。

### 2.8 桌面端 Folio 自动同步与书架入口升级
- **保持默认同步全部 EPUB**（利用内容寻址去重，未改动书籍零重复上传）。
- **自动触发时机**（仅在已启用坚果云同步且配置完整时生效，使用既有 `sync_lock` 防止并发重叠）：
  1. 桌面应用启动后延迟 5 秒执行一次增量同步；
  2. 任意章节总结任务完成入库后自动触发一次同步；
  3. 书籍阅读进度、总结锚点、原文高亮、分组/完结状态或思源绑定变更后，经 15 秒防抖自动触发一次同步；
  4. 应用运行期间每 60 秒执行一次后台增量同步（遇到 401/403 授权错误自动暂停定时重试并提示，避免死循环刷接口）。
- **书架状态入口**：在桌面端书架顶部操作区（或顶栏右侧）增加紧凑的手机同步状态按钮（显示同步中 / 已同步 / 异常状态点 + 最近同步时间悬停提示，左键点击立即触发同步，支持快捷跳转「设置 → 手机同步」）。

---

## 3. 冻结同步协议与跨端契约（全部 Worker 共享唯一真相）

### 3.1 坚果云 WebDAV 远端目录结构（`/AI阅读卡片/`）

```text
/AI阅读卡片/
├── library-v2.json                         # [既有协议，100% 向后兼容旧随读] 桌面端 PUT，最后发布
├── book-<md5>-<sha256>.epub                # [既有协议] 不可变 EPUB（<=150MB），.upload PUT + MOVE
├── cards-<md5>-<sha256>.json               # [既有协议] 不可变 MobileSnapshotV1（<=16MB），.upload PUT + MOVE
├── folio-ext-v1.json                       # [新增，可选] Folio 扩展只读索引，桌面端 PUT
├── desktop-chats-<md5>-<sha256>.json       # [新增，不可变] 桌面只读 AI 对话快照（<=8MB），.upload PUT + MOVE
├── progress/
│   └── progress-<deviceId>.json            # [既有协议] 双向阅读进度（卡片 + 原文），各端 PUT 自己的文件
└── state/
    └── state-<deviceId>.json               # [新增] 双向轻量状态（高亮 + 分组/完结 + 思源绑定），各端 PUT 自己的文件
```

> **兼容性硬约束**：
> - `library-v2.json`、`book-*.epub`、`cards-*.json`、`progress/progress-*.json` 的字段名、校验规则与上传顺序 **不得做任何破坏性修改**。
> - `folio-ext-v1.json` 缺失（404）时，手机端降级为仅读取 `library-v2.json`，不报错。
> - `/AI阅读卡片/state/` 不存在（404）时，两端静默初始化空状态并在首次写入前 `MKCOL`。

### 3.2 新增同步 JSON Schema（冻结定义，放入 `mobile/shared/contracts.ts` 与 Rust `sync/mobile.rs`）

#### 1) `FolioMobileExtManifestV1`（`/AI阅读卡片/folio-ext-v1.json`）
```ts
export interface FolioMobileExtBookEntry {
  id: string;                   // 32位小写 MD5（与 library-v2.json 的 entry.id 对应）
  author: string;
  groupName: string;
  completed: boolean;
  desktopChatsRevision?: string; // 64位小写 SHA-256
  desktopChatsFile?: string;     // "desktop-chats-<md5>-<sha256>.json"
  chatCount: number;
}

export interface FolioMobileExtManifestV1 {
  version: 1;
  updatedAt: number;            // epoch ms
  books: FolioMobileExtBookEntry[];
}
```

#### 2) `DesktopChatsSnapshotV1`（`/AI阅读卡片/desktop-chats-<md5>-<sha256>.json`）
```ts
export interface DesktopChatMessageSnapshot {
  id: string;
  role: "user" | "assistant";
  content: string;
  sourceIds: string[];
  externalSources: { title: string; url: string }[];
  createdAt: string;
}

export interface DesktopChatSessionSnapshot {
  id: string;
  scope: "card" | "chapter" | "selection" | "book";
  title: string;
  chapterId: string | null;
  cardItemId: string | null;
  selectionQuote: string | null;
  provider: string;
  modelId: string;
  createdAt: string;
  updatedAt: string;
  messages: DesktopChatMessageSnapshot[];
}

export interface DesktopChatsSnapshotV1 {
  version: 1;
  bookHash: string;
  sessions: DesktopChatSessionSnapshot[];
}
```

#### 3) `MobileDeviceStateDocV1`（`/AI阅读卡片/state/state-<deviceId>.json`）
```ts
export interface SharedHighlightRecord {
  id: string;
  bookHash: string;
  chapterId: string;
  cfiRange: string;
  sourceId: string | null;
  quote: string;
  color: "amber" | "sage" | "sky";
  createdAt: string;
  updatedAt: number;            // epoch ms，用于颜色变更与删除墓碑 LWW
  deleted?: boolean;
}

export interface SharedBookMetaRecord {
  bookHash: string;
  groupName: string;
  completed: boolean;
  updatedAt: number;            // epoch ms
  eventId: string;
}

export interface SharedSiYuanBindingPayload {
  avID: string;
  avBlockID: string;
  avName: string;
  box: string;
  hpath: string;
  rootId?: string | null;
}

export interface SharedSiYuanBindingRecord {
  bookHash: string;
  binding?: SharedSiYuanBindingPayload | null;
  topicMemory: Record<string, string>; // topic -> docId
  updatedAt: number;
  eventId: string;
}

export interface MobileDeviceStateDocV1 {
  version: 1;
  deviceId: string;
  highlights: Record<string, SharedHighlightRecord>;        // key = highlight.id
  bookMeta: Record<string, SharedBookMetaRecord>;           // key = bookHash
  siyuanBindings: Record<string, SharedSiYuanBindingRecord>; // key = bookHash
}
```

#### 4) 双向状态合并规则（Rust 与 TypeScript 必须保持字节级语义一致）
- 校验规则：拒绝 `updatedAt <= 0` 或 `updatedAt >= nowMs + 300_000`；校验 `bookHash` 为 32 位小写十六进制；校验 `color` 仅允许 `amber | sage | sky`；单文件体积上限 `4 MB`。
- **高亮合并**：按 `highlight.id` 聚合，较大 `updatedAt` 胜出；时间戳相同时 `deleted: true` 优先（避免已删除高亮复活）。桌面端合入时：若 `deleted: true` 则执行 `DELETE FROM highlights WHERE id = ?`，否则 `INSERT ... ON CONFLICT(id) DO UPDATE`。
- **书架元信息合并**：按 `bookHash` 聚合，较大 `updatedAt`（同时间戳比较 `eventId >=`）胜出；写回桌面 `books.group_name` 与 `books.completed`。
- **思源绑定合并**：按 `bookHash` 聚合，`binding` 取较大 `updatedAt` 者，`topicMemory` 做键级并集（键冲突取较大 `updatedAt` 者）；写回桌面 `siyuan_bindings`。
- **防回声（Anti-Echo）**：各端仅在 `state-<ownDeviceId>.json` 中写入本机产生或修改过的记录，不将未修改的远端记录重复回写到自身文件，避免覆盖其他设备。

### 3.3 Android 原生桥接契约（`window.FolioNative`）

WebView 加载虚拟源 `https://app.folio.local/index.html`（经 `shouldInterceptRequest` 读取 `assets/web/**`）。
调用约定：
- JS → Java：`window.FolioNative.call(requestId: string, action: string, payloadJson: string)`
- Java → JS（响应）：`window.__folioNativeReply(requestId: string, resultJson: string)`
- Java → JS（事件流）：`window.__folioNativeEvent(eventName: string, payloadJson: string)`
- Java → JS（返回键）：`window.__folioHandleBack(): boolean`（返回 `true` 表示前端已消费返回事件，返回 `false` 由 Activity 退到后台/退出）

| Action 名称 | 入参 JSON | 返回 JSON / 行为 | 安全约束 |
| :--- | :--- | :--- | :--- |
| `appearance` | `{ dark, bgHex }` | `{ ok: true }` | 同步设置窗口底色与状态栏/导航栏明暗图标 |
| `copyText` | `{ text }` | `{ ok: true }` | 写入系统剪贴板 |
| `getDeviceInfo` | `{}` | `{ appVersion, versionCode, androidSdk, webViewVersion, deviceModel }` | 不含任何账号或凭据 |
| `webdavStatus` | `{}` | `{ username, accountId, connected }` | `accountId = sha256(username.lower())`，不回传密码 |
| `webdavConnect` | `{ username, password? }` | `{ username, accountId, connected }` | 仅允许 `https://dav.jianguoyun.com/dav/`；密码用 Android Keystore AES-GCM 加密保存；同账号留空密码复用已存密钥 |
| `webdavDisconnect` | `{}` | `{ ok: true }` | 仅清除 WebDAV 凭据，保留离线书籍 |
| `webdavRequest` | `{ accountId, path, method, body?, headers? }` | `{ status, body? \| downloadUrl? }` | 路径严格限定在 `/AI阅读卡片/` 内；仅允许 `GET/PUT/PROPFIND/MKCOL`；**`PUT/MKCOL` 仅允许写 `progress/`、`progress/progress-<id>.json`、`state/`、`state/state-<id>.json`**；`.epub` 流式落入临时缓存文件并通过一次性 `https://app.folio.local/downloads/<uuid>` 读取后立即删除 |
| `siyuanGetConfig` | `{}` | `{ serverUrl, hasToken }` | 默认 `http://127.0.0.1:6806`，不回传明文 Token |
| `siyuanConfigure` | `{ serverUrl, token? }` | `{ connected, serverUrl, hasToken, error? }` | HTTP 明文仅允许 `127.0.0.1` / `localhost` / RFC1918 私网 IP，公网强制 HTTPS；Token 经 Keystore 加密存储；通过 `/api/notebook/lsNotebooks` 探活 |
| `siyuanRequest` | `{ endpoint, bodyJson }` | `{ ok, status, body?, code? }` | `endpoint` 严格以 `/api/` 开头且禁止 `..`；8 秒超时；连不上本机时返回 `code: "UNREACHABLE"` |
| `siyuanOpenApp` | `{}` | `{ launched: boolean }` | 通过 `org.b3log.siyuan` Launch Intent 唤起手机思源（需在 `AndroidManifest.xml` 声明 `<queries>`） |
| `siyuanOpenBlock` | `{ blockId }` | `{ launched: boolean }` | 严格校验 `^[0-9]{14}-[a-z0-9]{7}$`，拉起 `siyuan://blocks/<blockId>` |
| `aiGetConfig` | `{}` | `{ provider, baseUrl, modelId, hasApiKey }` | `provider` 为 `"openai"` 或 `"gemini"`，不回传明文 Key |
| `aiConfigure` | `{ provider, baseUrl, modelId, apiKey? }` | `{ provider, baseUrl, modelId, hasApiKey }` | 校验地址合法性（公网强制 HTTPS），Key 经 Keystore 加密存储 |
| `aiTestConnection` | `{}` | `{ ok, detail }` | 轻量探测配置接口连通性，错误信息自动脱敏 Key |
| `aiStreamStart` | `{ streamId, systemPrompt, messages, maxTokens? }` | `{ started: true }` + 事件流 `ai-stream-delta` / `ai-stream-done` / `ai-stream-error` | OpenAI 走 `<baseUrl>/chat/completions` (`stream: true`)；Gemini 走 `generativelanguage.googleapis.com` 且 Key 放 `x-goog-api-key` 请求头；支持随时中断 |
| `aiStreamCancel` | `{ streamId }` | `{ ok: true }` | 立即 cancel 对应 OkHttp Call |

---

## 4. 安全与工程红线（全部 Worker 必须严格遵守）

1. **反重力（Antigravity）红线**：
   - 严禁读取、提取、刷新或转发反重力 OAuth 令牌、`acp_token.json` 或系统凭据；严禁调用 `agy -p` / `agy.exe -p`；严禁将电脑端 `agy.exe acp` 暴露成网络接口或反代。
   - 手机端 AI 对话仅允许通过用户自配的标准公开 API（OpenAI 兼容 / Gemini 官方原生接口）直接请求。
2. **凭据与隐私红线**：
   - 坚果云密码、思源 API Token、AI API Key 在手机端全部使用 **Android Keystore AES-256-GCM** 加密保存，禁止写入 `localStorage` / `IndexedDB` / WebView JS 内存 / 日志 / URL 查询参数；
   - APK 签名密钥仅存于 `%LOCALAPPDATA%\Folio\mobile-signing\`，严禁提交到仓库；
   - 桌面端既有 Windows DPAPI 存储与日志脱敏逻辑保持不变。
3. **Android 16 / HyperOS 3 打包与兼容性红线**：
   - `resources.arsc` 必须以 `STORE`（未压缩）模式写入 APK 并经过 4 字节 `zipalign` 对齐后签名（防止 Android 安装错误 `-124`）；
   - Windows 打包写入 `assets/` 时强制统一为正斜杠 `/`（防止 `assets/web\...` 找不到资源）；
   - `AndroidManifest.xml` 必须声明 `<queries>`（`org.b3log.siyuan` 与 `siyuan` scheme），确保 Android 11–16 正常唤起与跳转思源笔记；
   - `network_security_config.xml` 禁止全局 `cleartextTrafficPermitted="true"`，仅对 `localhost`、`127.0.0.1` 及私网局域网段开放思源明文 HTTP；
   - WebView CSP 严格兼容 `foliate-js` 所需的 `blob:` frame/style/img，禁止任意远程脚本执行。
4. **仓库与数据隔离红线**：
   - 仅在当前仓库的短分支（如 `feat/folio-mobile`）内开发；
   - 严禁修改旧版 `koodo-reader` 或 `%APPDATA%\Koodo AI Reader`；
   - 不得破坏 `src-tauri/migrations/0001_init.sql` 冻结表结构。

---

## 5. Swarm 协作阶段与 5 Worker 零冲突分工

### 阶段 0：Coordinator 冻结契约与切分支（必须先于并行 Worker）
1. 在当前仓库检查 `git status` 干净后，从 `main` 切出短分支 `feat/folio-mobile`。
2. 创建共享冻结契约文件 `mobile/shared/contracts.ts`（本手册第 3.2、3.3 节的全部 TypeScript 类型定义）与 `mobile/shared/index.ts`，并在根目录 `package.json` 预留移动端脚本入口（`mobile:build:web`、`mobile:test`、`mobile:android`）。
3. 提交阶段 0 基础提交后，并行派出以下作者 Worker（均使用 `workspace: "share"`）。

### 阶段 1：并行开发（4 个作者 Worker，目录严格隔离零冲突）

| Worker 名称 | Workspace 模式 | 独占修改目录 / 文件归属 | 核心交付 | 只读参考 |
| :--- | :--- | :--- | :--- | :--- |
| **`desktop-sync`** | `share` | `src-tauri/src/sync/mobile.rs`<br>`src-tauri/src/sync/webdav.rs`<br>`src-tauri/src/sync/mod.rs`<br>`src-tauri/src/sync/tests.rs`<br>`src-tauri/src/lib.rs`<br>`src/modules/bookshelf/index.tsx`<br>`src/App.tsx` | 1. 扩展坚果云同步：新增 `folio-ext-v1.json` + `desktop-chats-*.json` 只读导出与 `/AI阅读卡片/state/state-*.json` 双向合并（高亮 + 分组/完结 + 思源绑定），保持 `library-v2.json` / `MobileSnapshotV1` / `progress/` 100% 向后兼容；<br>2. 桌面端自动同步调度（启动 5s、总结完成、防抖变更 15s、60s 周期，带 401/403 熔断）；<br>3. 桌面书架顶栏紧凑同步状态按钮；<br>4. 补齐 Rust 单测、Mock WebDAV 集成测试与前端 Vitest 测试。 | `folio-reader/MOBILE_PRD_AND_SWARM_SPEC.md`<br>`folio-reader/src-tauri/src/sync/siyuan.rs`<br>`folio-reader/src-tauri/src/db/highlights.rs` |
| **`android-shell`** | `share` | `mobile/android/**`<br>`scripts/build-mobile-android.mjs`<br>`scripts/verify-android-package.mjs` | 1. `local.folio.mobile` 原生轻壳（`MainActivity.java`、`KeystoreVault.java`、`WebDavBridge.java`、`SiYuanBridge.java`、`AiStreamBridge.java`、`AndroidManifest.xml`、`network_security_config.xml`、写味风格矢量图标）；<br>2. 完整实现第 3.3 节全部 Bridge Action、SSE 流式回调、系统栏与键盘 `WindowInsets` 适配、返回键拦截、`org.b3log.siyuan` 唤起与 `siyuan://blocks/` 跳转；<br>3. 零 Gradle APK 构建与校验脚本（校验 `resources.arsc` STORE、4 字节对齐、正斜杠路径、APK 签名与来源 JSON）；<br>4. Java/脚本侧路径与安全校验单测。 | `folio-reader/MOBILE_PRD_AND_SWARM_SPEC.md`<br>`koodo-reader/mobile/android/**`（只读）<br>`koodo-reader/scripts/build-mobile-android.cjs`（只读）<br>`koodo-reader/scripts/verify-android-package.cjs`（只读） |
| **`mobile-core`** | `share` | `mobile/shared/protocol.ts`<br>`mobile/shared/protocol.test.ts`<br>`mobile/web/src/core/**` | 1. 共享协议校验与合并引擎（`library-v2`、`folio-ext-v1`、`progress`、`state` 与桌面 Rust 语义 1:1 一致）；<br>2. IndexedDB 离线存储层（书籍、EPUB Blob、卡片快照、封面作者缓存、桌面只读对话、本机对话、高亮、进度、思源绑定、阅读偏好）；<br>3. 手机端 WebDAV 原子分段同步客户端（校验哈希、事务提交、失败保留旧版）；<br>4. 完整 TypeScript 版思源单卡发送引擎（1:1 复刻 `siyuan.rs` 分段、查文、建文/追加/去重/多候选、书籍数据库匹配与关联、`topicMemory`）；<br>5. 3 作用域（`card`/`selection`/`chapter`）离线上下文构造、AI 流式管理与 `#book-source-<id>` 引用解析；<br>6. Native Bridge 封装与桌面浏览器 Mock 层 + 完整 Vitest 单测。 | `folio-reader/MOBILE_PRD_AND_SWARM_SPEC.md`<br>`folio-reader/src-tauri/src/sync/siyuan.rs`<br>`folio-reader/src/modules/summary/citations.tsx`<br>`koodo-reader/public/mobile-cards/sync-client.js`（只读） |
| **`mobile-ui`** | `share` | `mobile/web/index.html`<br>`mobile/web/vite.config.ts`<br>`mobile/web/tsconfig.json`<br>`mobile/web/src/main.tsx`<br>`mobile/web/src/App.tsx`<br>`mobile/web/src/styles/**`<br>`mobile/web/src/screens/**`<br>`mobile/web/src/components/**` | 1. 移动端写味样式体系（`sugar` / `light` / `dark` / `system`，复用 `src/styles/tokens.css` 与 `src/modules/summary/cardDeck.ts`、`citations.tsx`）；<br>2. 书架页（搜索、同步入口、分组胶囊、继续阅读卡、三列书封/列表切换、排序、长按分组与完结）；<br>3. 总结单卡专注阅读页（标题固定在内容上方、左右滑手势切卡、底部翻页栏与进度条、章节目录、书内检索、65% 底部原文引用抽屉、复制/发思源/重名候选弹窗/唤起思源重试/问 AI）；<br>4. `foliate-js` EPUB 原文阅读页（滚动/单页翻页、点击区域、排版抽屉、三色划词高亮与删改、划词问 AI）；<br>5. AI 对话底部抽屉（3 作用域新建、桌面只读+本机对话切换、流式与停止、引用点开原文抽屉、无 Key 自动只读降级）；<br>6. 设置页（外观主题、坚果云同步、思源本机/自定义地址配置、OpenAI/Gemini 接口配置与测试、诊断与版本）。 | `folio-reader/MOBILE_PRD_AND_SWARM_SPEC.md`<br>`folio-reader/src/styles/tokens.css`<br>`folio-reader/src/modules/summary/**`<br>`folio-reader/src/modules/epubReader/**`<br>`folio-reader/src/modules/bookshelf/**` |

> **合并顺序建议**：Coordinator 按 `mobile-core` → `mobile-ui` → `android-shell` → `desktop-sync` 顺序合入 `feat/folio-mobile`（如有 `mobile/web/package` 依赖变动由 Coordinator 统一在根 `package.json` 收口），随后立即进入阶段 2 验收。

### 阶段 2：全链路验收与真机核验（Worker 5: `mobile-qa`）

| Worker 名称 | Workspace 模式 | 职责范围 |
| :--- | :--- | :--- |
| **`mobile-qa`** | `inherit`（合入后运行，必要时补测试文件 `mobile/tests/**` 与 `scripts/verify-mobile-ui.mjs`） | 1. 跑通桌面端 `npm run typecheck && npm test` 与 `cargo test --manifest-path src-tauri/Cargo.toml`；<br>2. 跑通移动端 `npm run mobile:test`、`npm run mobile:build:web`、`npm run mobile:android` 全量编译与 APK 结构/签名校验；<br>3. 浏览器 390×844 移动端视口端到端验收（覆盖书架、单卡滑动、标题在上方、底部引用抽屉、`foliate-js` 滚动与翻页、三色高亮、思源发送/候选/不可达唤起、AI 流式与只读降级、三套主题切换）；<br>4. 安全红线静态审计（零 `agy -p`、零 OAuth、零明文凭据、零仓库内密钥、`koodo-reader` 零改动）；<br>5. 启动本地 Android 模拟器安装签名 APK 执行原生冒烟验证（含状态栏/手势区避让与离线重开截图），输出真机安装验收清单并在用户授权连接真机时完成实机核验。 |

---

## 6. 交付验收门禁（全部满足方可视为完成）

1. **双端测试与编译全绿**：
   - 桌面端：`npm run typecheck && npm test`、`cargo test --manifest-path src-tauri/Cargo.toml` 全绿；
   - 移动端：`npm run mobile:test`、`npm run mobile:build:web`、`npm run mobile:android` 全绿。
2. **协议与向下兼容 verified**：
   - `library-v2.json`、`MobileSnapshotV1`、`progress/*.json` 通过既有契约回归测试；
   - `folio-ext-v1.json` + `desktop-chats-*.json` + `state/state-*.json` 双向合并（高亮增删改墓碑、分组/完结、思源绑定、防回声）全量单测覆盖。
3. **APK 可安装性与结构校验通过**：
   - 输出签名 APK（`dist/mobile/Folio-Mobile-<version>.apk`）与 `android-build.json` 来源记录；
   - 确认 `resources.arsc` 未压缩、`zipalign -c 4` 通过、`apksigner verify` 通过、所有 Web 资源均为正斜杠路径且字节一致、`AndroidManifest.xml` 含 `org.b3log.siyuan` `<queries>`。
4. **核心产品体验全部实测达标**：
   - 写味（糖 / 浅白 / 墨 + 跟随系统）与系统栏明暗、安全区避让正常；
   - 总结页仅单卡专注阅读，标题固定在内容上方，左右滑动切卡顺畅，底部引用抽屉高亮准确；
   - `foliate-js` 原文滚动/翻页与三色高亮正常，且与桌面端双向同步一致；
   - 手机思源一键导入（`127.0.0.1:6806` + 自定义地址、候选弹窗、数据库绑定、`siyuan://blocks/` 跳转、失联唤起思源重试）链路完整；
   - 手机 AI 对话（OpenAI 兼容 + Gemini 原生流式与中断、3 作用域上下文、引用点开抽屉、无 Key 只读回看桌面历史、本机对话不回写桌面）链路完整；
   - 桌面端 Folio 自动同步与书架同步状态按钮实测正常。
5. **安全红线静态检查 0 违规**：
   - 仓库内无 `.p12` / 密钥 / 明文 Token / 明文密码；
   - 无任何 `agy -p`、反重力 OAuth 读取或 `agy.exe acp` 网络转发代码；
   - 旧版 `koodo-reader` 零修改。
