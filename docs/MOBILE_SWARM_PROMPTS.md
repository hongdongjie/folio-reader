# Folio Mobile — Antigravity Swarm 启动提示词与 Worker Brief 模板

> 使用方式：在 Antigravity 中打开仓库根目录，直接输入 `/swarm` 并粘贴下方 **第 1 节「Coordinator 总启动提示词」** 即可。第 2 节为 5 个 Worker 的标准 Brief 模板，Coordinator 可直接引用或按实际合入进度微调。

---

## 1. Coordinator 总启动提示词（直接复制到 `/swarm` 对话）

```markdown
/swarm

请作为 Coordinator 统筹开发 **Folio Android 手机版（`local.folio.mobile`）** 并补齐 **桌面端 Folio 自动同步与书架同步入口**。

### 唯一真相文档（先完整阅读再行动）
1. `MOBILE_PRD_AND_SWARM_SPEC.md`（完整需求、冻结协议、Android Bridge ABI、安全红线、Worker 分工与验收门禁）
2. `AGENTS.md`（Git 规范、目录边界、构建部署规范与安全红线）
3. `ARCHITECTURE.md`（桌面端冻结架构基线）

### 你的核心执行步骤
1. **阶段 0（先落地共享契约，再派发并行作者）**：
   - 检查 `git status`，确保工作区干净（保留用户未提交文档，不回滚）；从 `main` 切出短分支 `feat/folio-mobile`。
   - 按 `MOBILE_PRD_AND_SWARM_SPEC.md` 第 3.2、3.3 节创建冻结契约文件 `mobile/shared/contracts.ts` 与 `mobile/shared/index.ts`，在根 `package.json` 补齐移动端脚本入口（`mobile:test`、`mobile:build:web`、`mobile:android`），提交阶段 0 原子提交。
2. **阶段 1（并行启动 4 个 `workspace: "share"` 作者 Worker）**：
   - 严格按 `MOBILE_PRD_AND_SWARM_SPEC.md` 第 5 节与 `docs/MOBILE_SWARM_PROMPTS.md` 第 2 节的文件归属，并行派生以下 4 个 Worker（确保各 Worker 修改范围零重叠）：
     - `desktop-sync`
     - `android-shell`
     - `mobile-core`
     - `mobile-ui`
   - 过程中如遇跨端契约微调，必须由你统筹同步双方，禁止单边私改冻结字段。
3. **阶段 2（逐个合入与全链路验收）**：
   - 按 `mobile-core` → `mobile-ui` → `android-shell` → `desktop-sync` 顺序将各 Worker 分支合入 `feat/folio-mobile`，解决任何集成衔接点。
   - 派生 `mobile-qa`（`workspace: "inherit"`）执行全量测试（桌面 Rust + Vitest + 移动端单测 + `npm run mobile:android` APK 打包与结构校验 + 390px 移动端 UI 验收 + 安全红线静态审计 + 本地 Android 模拟器安装实测）。
   - 修复 QA 发现的所有阻塞项并复验通过。
4. **阶段 3（收尾汇报，等待我授权再合并/发版/装真机）**：
   - 清理已合并的临时 worker 分支/worktree；
   - 向我汇报：变更摘要、所有验证结果与证据截图路径、APK 输出路径（`dist/mobile/Folio-Mobile-*.apk`），以及是否准备好合并回 `main`、发版桌面端并安装到 Android 真机实测。

### 绝对不可违反的红线
- 严禁修改旧版 `koodo-reader` 仓库或 `%APPDATA%\Koodo AI Reader`（仅允许只读参考）；
- 严禁触碰反重力 OAuth、严禁调用 `agy -p`、严禁把电脑端 `agy.exe acp` 暴露成网络接口；
- 严禁破坏 `src-tauri/migrations/0001_init.sql`、`library-v2.json`、`MobileSnapshotV1` 与 `progress/*.json` 既有兼容契约；
- 严禁将 APK 签名密钥（固定放 `%LOCALAPPDATA%\Folio\mobile-signing\`）或任何明文密码/Token/API Key 提交入库。
```

---

## 2. 各 Worker 标准 Brief 模板（供 Coordinator 派单使用）

### 2.1 Worker `desktop-sync`（`workspace: "share"`）

```markdown
你是 `desktop-sync`，负责补齐桌面端 Folio 的坚果云同步协议扩展、自动同步调度与书架状态入口。

【必读上下文】
- `MOBILE_PRD_AND_SWARM_SPEC.md`（重点第 2.8、3.1、3.2、4 节）
- `mobile/shared/contracts.ts`（已冻结的跨端 JSON Schema）
- `src-tauri/src/sync/mobile.rs`、`src-tauri/src/sync/webdav.rs`、`src-tauri/src/sync/mod.rs`、`src-tauri/src/sync/siyuan.rs`、`src-tauri/src/db/highlights.rs`、`src-tauri/src/lib.rs`
- `src/modules/bookshelf/index.tsx`、`src/App.tsx`

【独占修改范围】
- `src-tauri/src/sync/mobile.rs`
- `src-tauri/src/sync/webdav.rs`
- `src-tauri/src/sync/mod.rs`
- `src-tauri/src/sync/tests.rs`
- `src-tauri/src/lib.rs`
- `src/modules/bookshelf/index.tsx`
- `src/App.tsx`
（不改 `0001_init.sql`、`mobile/**` 与其他业务模块）

【核心交付】
1. **WebDAV 协议扩展（100% 向后兼容旧 `library-v2.json` / `MobileSnapshotV1` / `progress/`）**：
   - `webdav.rs` 增加 `/AI阅读卡片/state/` 目录创建（`ensure_state_folder`）、列举 `state-*.json`（`state_files`）、下载/上传 `state-*.json`（直接 PUT），以及 `folio-ext-v1.json`（直接 PUT）与不可变 `desktop-chats-<md5>-<sha256>.json`（`.upload` PUT + MOVE，上限 8MB）。
   - `mobile.rs` 同步流程中：
     - 导出每本书的桌面只读 AI 对话快照 `DesktopChatsSnapshotV1`，先传不可变对象再发布 `folio-ext-v1.json`（含 `author`、`groupName`、`completed`、`desktopChatsRevision/File`、`chatCount`）；
     - 读写 `/AI阅读卡片/state/state-<deviceId>.json`：按第 3.2 节 LWW + 墓碑规则双向合并 `highlights`、`bookMeta`（`groupName`/`completed`）与 `siyuanBindings`（`binding` + `topicMemory`），严格落实防回声（`from_remote`）不重复回写未修改的远端状态，合入后同步更新 SQLite 并通知前端刷新。
2. **桌面自动同步调度**：
   - 在 `src-tauri/src/lib.rs`（或 `sync/mod.rs` 启动任务）实现桌面自动同步：启动后延迟 5s 首次同步；运行期间每 60s 周期同步；支持由事件/命令触发 15s 防抖同步（总结完成、高亮/分组/完结/进度/思源绑定变更时）；遇到 401/403 授权错误自动暂停周期重试直到重新配置成功，全程复用 `sync_lock` 防重入。
3. **桌面书架紧凑同步入口**：
   - 在 `src/modules/bookshelf/index.tsx` 顶栏新增写味风格紧凑手机同步状态按钮（状态点 + 状态文案/时间提示，点击立即同步，未配置时点击打开「设置 → 手机同步」），并在 `src/App.tsx` 监听 `folio://mobile-sync-status` 更新全局状态与书库版本。
4. **测试与提交**：
   - 补齐 `src-tauri/src/sync/tests.rs`（覆盖旧协议兼容、`folio-ext-v1`、`desktop-chats`、`state/` 双向高亮增删墓碑与分组/思源绑定合并、防回声、401 暂停）及前端单测；
   - 提交前必须通过 `npm run typecheck && npm test` 与 `cargo test --manifest-path src-tauri/Cargo.toml`，在完成后向 Coordinator 汇报变更清单与测试输出。
```

---

### 2.2 Worker `android-shell`（`workspace: "share"`）

```markdown
你是 `android-shell`，负责开发 Folio Android 原生轻壳（`local.folio.mobile`）以及本机零 Gradle 签名 APK 构建与校验脚本。

【必读上下文】
- `MOBILE_PRD_AND_SWARM_SPEC.md`（重点第 1、2.1、2.2、2.6、2.7、3.3、4 节）
- `mobile/shared/contracts.ts`（精确核对全部 `FolioNative` Action 入参/出参/事件名）
- 只读参考：旧版 `koodo-reader` 的 `mobile/android/MainActivity.java`、`AndroidManifest.xml`、`dependencies.json`、`scripts/build-mobile-android.cjs`、`scripts/verify-android-package.cjs`（严禁修改旧版仓库下任何文件！）

【独占修改范围】
- `mobile/android/**`
- `scripts/build-mobile-android.mjs`
- `scripts/verify-android-package.mjs`

【核心交付】
1. **Android 原生项目（`mobile/android/`）**：
   - `AndroidManifest.xml`：包名 `local.folio.mobile`，`android:label="Folio"`，`minSdkVersion="26"`，`targetSdkVersion="35"`，`android:allowBackup="false"`，`android:networkSecurityConfig="@xml/network_security_config"`；必须包含 `<queries>` 声明 `org.b3log.siyuan` 包与 `siyuan` URL scheme，确保 Android 11–16 正常唤起与跳转思源笔记。
   - `res/xml/network_security_config.xml`：全局禁止明文 HTTP，仅放行 `127.0.0.1`、`localhost` 及局域网私网配置需求（避免放开公网明文）。
   - `res/drawable/icon.xml`：写味风格 Folio 矢量启动图标。
   - 模块化 Java 源码（`mobile/android/src/local/folio/mobile/`）：
     - `MainActivity.java`：WebView 安全配置、虚拟源 `https://app.folio.local/` 资源拦截（支持 Vite 产出的 `assets/web/**` 任意嵌套正斜杠路径及正确 MIME、一次性 `/downloads/<uuid>` 流式 EPUB 投递）、`WindowInsets`（`systemBars` + `displayCutout` + `ime`）精准避让、状态栏/导航栏明暗图标同步、生命周期与网络恢复事件通知、`OnBackInvokedCallback` 返回键协调。
     - `KeystoreVault.java`：基于 Android Keystore AES-256-GCM 独立加密存取 `webdav_password`、`siyuan_token`、`ai_api_key`，严禁回传明文给 WebView。
     - `WebDavBridge.java`：严格校验 `https://dav.jianguoyun.com/dav/AI阅读卡片/` 路径与防穿越，写操作（`PUT`/`MKCOL`）仅允许 `progress/` 与 `state/` 下对应文件，EPUB 下载 150MB 上限流式写缓存，JSON 响应大小上限保护。
     - `SiYuanBridge.java`：默认 `http://127.0.0.1:6806`，校验公网必须 HTTPS、端点必须 `/api/...`，8s 超时，区分 `UNREACHABLE` 错误码；支持 `siyuanOpenApp` 与 `siyuanOpenBlock`（严格校验块 ID 格式）。
     - `AiStreamBridge.java`：原生 OkHttp SSE 流式客户端，支持 OpenAI 兼容（`<baseUrl>/chat/completions`）与 Gemini 官方原生（`generativelanguage.googleapis.com`，Key 放 `x-goog-api-key` Header，禁止拼进 URL），支持 `aiTestConnection` 与 `aiStreamCancel` 立即断流，错误信息强制脱敏 Key。
   - `dependencies.json`：锁定 `okhttp`、`okio`、`kotlin-stdlib`、`annotations` 版本与 SHA-256（可复用本机 Maven 下载并缓存至 `%LOCALAPPDATA%\Folio\mobile-build-cache\android-deps\`）。
2. **零 Gradle 构建与校验脚本**：
   - `scripts/build-mobile-android.mjs`：先执行/校验 `mobile/web` 构建产物（若已构建则直接打包，支持 `--skip-web-build`），自动探测 JDK（支持 `FOLIO_JAVA_HOME` / `JAVA_HOME` 覆盖）与 Android SDK（支持 `ANDROID_HOME` 覆盖）完成 `javac` → `d8` → `aapt2` → 正斜杠写入 `assets/web/**` → `resources.arsc` 强制 `STORE` 未压缩 → `zipalign -p -f 4` → 仓库外密钥 `%LOCALAPPDATA%\Folio\mobile-signing\folio-mobile.p12` 签名（不存在时自动生成 3072-bit RSA PKCS12 密钥）→ `apksigner verify` → 调用 `verify-android-package.mjs` → 输出 `dist/mobile/Folio-Mobile-<version>.apk` 与 `dist/mobile/android-build.json`。
   - `scripts/verify-android-package.mjs`：校验 APK 内 `resources.arsc` 未压缩、4 字节对齐、无反斜杠路径、核心 `assets/web/index.html` 与打包源 SHA-256 一致、清单包名与 `<queries>` 存在。
3. **验证与汇报**：
   - 使用占位或已生成的 `assets/web/index.html` 实测完整走通 Java 编译、DEX、APK 签名与 `verify-android-package.mjs`；汇报结果给 Coordinator。
```

---

### 2.3 Worker `mobile-core`（`workspace: "share"`）

```markdown
你是 `mobile-core`，负责实现手机版 Folio 的跨端同步协议逻辑、离线 IndexedDB 存储、WebDAV 客户端、思源笔记导入引擎与 AI 对话业务引擎。

【必读上下文】
- `MOBILE_PRD_AND_SWARM_SPEC.md`（重点第 2.6、2.7、3 节）
- `mobile/shared/contracts.ts`
- `src-tauri/src/sync/siyuan.rs`（用于 1:1 复刻思源单卡发送业务规则）
- `src/modules/summary/citations.tsx`、`src/modules/summary/cardDeck.ts`
- 只读参考：旧版 `koodo-reader/public/mobile-cards/sync-client.js`

【独占修改范围】
- `mobile/shared/protocol.ts`
- `mobile/shared/protocol.test.ts`
- `mobile/web/src/core/**`

【核心交付】
1. **共享协议与合并引擎（`mobile/shared/protocol.ts`）**：
   - 实现 `validateLibraryManifestV2`、`validateExtManifestV1`、`validateMobileSnapshotV1`、`validateDesktopChatsSnapshotV1`、`validateProgressPosition`、`mergeProgressDocuments`、`validateStateDoc`、`mergeStateDocuments`（高亮墓碑 LWW、书架分组/完结 LWW、思源绑定与 `topicMemory` 合并），确保与桌面 Rust 语义 1:1 一致。
2. **Native Bridge 封装与浏览器预览 Mock（`mobile/web/src/core/nativeBridge.ts`）**：
   - 在 Android WebView 中通过 `window.FolioNative` 与 `__folioNativeReply` / `__folioNativeEvent` 通信，支持流式事件订阅与超时保护；
   - 在普通浏览器预览/Vitest 环境中提供可注入 Mock 实现（方便 UI 开发与自动化端到端测试）。
3. **离线存储与 EPUB 元数据解析（`mobile/web/src/core/db.ts`、`epubMeta.ts`）**：
   - 基于 IndexedDB 封装原子事务读写：书架清单、书籍 EPUB Blob、卡片快照、封面 Blob/DataURL 与作者缓存、桌面只读对话、本机 AI 对话（仅本地不回传）、双向进度（own/remote）、双向状态（own/remote 高亮/分组/完结/思源绑定）、本地排版与阅读偏好。
   - 从离线 EPUB ZIP（使用轻依赖或 `foliate-js` 解析）提取封面图与作者并持久化缓存。
4. **手机端 WebDAV 同步引擎（`mobile/web/src/core/syncEngine.ts`）**：
   - 分阶段原子提交：先下载并 SHA-256 校验新/变更的 EPUB、卡片快照与桌面对话快照到 staging，全部校验通过后再事务提交书架与书本记录，失败不破坏已有离线书；
   - 完成 `progress/progress-<deviceId>.json` 与 `state/state-<deviceId>.json` 双向同步（含防回声）；
   - 提供前台 60s 周期、应用恢复、恢复联网、本地变更防抖自动触发调度器。
5. **思源笔记手机发送引擎（`mobile/web/src/core/siyuanEngine.ts`）**：
   - 完整移植 `siyuan.rs` 单卡发送逻辑：提取 `topic` 与 `cleanTitle`、长段保守分段、`##### ` Markdown 格式化、查笔记本与主题文档（标题/别名排序）、`created`/`appended`/`duplicate`/`ambiguous` 状态返回、书籍数据库 `avID` 匹配与 `addAttributeViewBlocks` 关联、更新 `siyuanBindings` 并触发状态同步、识别 `UNREACHABLE` 返回可唤起思源标记。
6. **AI 对话引擎（`mobile/web/src/core/aiChatEngine.ts`）**：
   - 支持 `card`、`selection`、`chapter` 3 类新建作用域的离线上下文组装（严格控制上下文长度，不做全书整本发送）；
   - 系统提示词要求模型使用 `[说明](#book-source-<sourceId>)` 引用原文，提供回复内容引用解析函数；
   - 管理本机流式对话生命周期（发送、流式拼接、取消、持久化到 IndexedDB）及与桌面只读历史对话的统一只读/续聊视图合并（桌面历史标为只读，未配 Key 自动只读降级）。
7. **测试**：
   - 为协议校验/合并、同步引擎原子回滚、思源 4 状态与不可达、AI 上下文与流式中断编写全面 Vitest 单测并全部通过，完成后汇报给 Coordinator。
```

---

### 2.4 Worker `mobile-ui`（`workspace: "share"`）

```markdown
你是 `mobile-ui`，负责开发手机版 Folio 的写味（Savor）移动端前端界面与全量交互体验。

【必读上下文】
- `MOBILE_PRD_AND_SWARM_SPEC.md`（重点第 2.2–2.7 节）
- `mobile/shared/contracts.ts`
- `src/styles/tokens.css`、`src/components/savor.css`、`src/modules/summary/cardDeck.ts`、`src/modules/summary/citations.tsx`、`src/modules/epubReader/index.tsx`、`src/modules/bookshelf/index.tsx`
- 若 `mobile-core` 尚未合并到你的分支，先严格基于 `mobile/shared/contracts.ts` 定义清晰的 Service 接口或轻量 adapter，便于 Coordinator 合并时零冲突对接。

【独占修改范围】
- `mobile/web/index.html`
- `mobile/web/vite.config.ts`
- `mobile/web/tsconfig.json`
- `mobile/web/src/main.tsx`
- `mobile/web/src/App.tsx`
- `mobile/web/src/styles/**`
- `mobile/web/src/screens/**`
- `mobile/web/src/components/**`

【核心交付】
1. **写味（Savor）移动端样式与 Vite 独立构建**：
   - `mobile/web/vite.config.ts` 配置相对路径 `base: "./"` 输出至 `dist/mobile-web/`，并配置 CSP（严格兼容 `foliate-js` `blob:` frame/style/img）；
   - 样式直接延续 `src/styles/tokens.css` 的写味·糖（默认）与写味·浅白，新增手机夜间「写味·墨（`dark`）」与 `system` 跟随系统，主题变化同步调用 `FolioNative.appearance`；
   - 严禁设置会导致顶部栏跳动的全局 `scroll-padding-top`，做好移动端触摸热区（>=44px）与 `env(safe-area-inset-*)` 适配。
2. **书架页（`BookshelfScreen`）**：
   - 顶部写味工具栏（搜索展开框、同步状态指示/一键同步、设置）；
   - 横向分组胶囊（全部分组 / 自定义分组 / 已完结计数）；
   - 顶部「继续阅读」横卡 + 三列紧凑书封网格 / 紧凑列表切换 + 排序选择；
   - 长按或菜单触发底部操作表（阅读总结、阅读原文、设置分组、标记/取消完结）；未连接空状态引导连接坚果云。
3. **总结单卡专注阅读页（`SummaryCardScreen`）**：
   - **唯一单卡专注模式**，无文档流及模式切换；**标题固定显示在内容上方**；
   - 支持左右滑动手势切卡（精确区分纵向正文滚动与水平翻卡手势）+ 底部翻页栏（上一张 / 本章 `x/y` / 下一张）+ 全书单卡进度条；
   - 复用 `cardDeck.ts` 与 `citations.tsx`（含不孤立中文句号胶合）；
   - 顶部目录弹窗、书内检索浮层（搜总结+原文，命中跳卡并闪烁）、引用角标开关、切原文按钮；
   - **底部原文引用抽屉（Bottom Sheet，约 65% 屏高）**：高亮对应 `SourceBlock` 原句及上下文，附「在原书中打开」；
   - 卡片操作按钮：纯复制 Markdown、一键发思源（完整接 `SiYuanCandidateModal` 重名弹窗、写入成功「跳转思源」Toast、以及本机思源未唤醒时的一键「唤起思源 + 重试」弹窗）、单卡问 AI（带会话数徽标）。
4. **EPUB 原文阅读页（`EpubReaderScreen`）**：
   - 集成 `foliate-js`，支持 `scroll`（上下滚动）与 `paginated`（单页左右翻页，支持左/中/右点击区与左右滑翻页）；
   - 长按划词弹出三色高亮条（`amber` / `sage` / `sky`）、复制与「问 AI」；点击已有高亮可改色或删除；
   - 底部排版抽屉（字号、行高、字体、主题、滚动/翻页、显示标题、显示【所属笔记】）、目录抽屉、进度条、书内检索、当前章 AI 伴读入口与切回总结按钮。
5. **AI 对话底部抽屉（`AiChatSheet`）**：
   - 支持单卡、划词、当前章 3 类新建作用域（无全书提问入口）；
   - 顶部会话切换列表（区分「电脑历史（只读）」与「本机对话」）；
   - 流式输出、一键停止生成、回复内 `#book-source-<id>` 引用角标可点开底部原文抽屉；未配 API Key 时自动提示并保持只读浏览。
6. **设置页（`SettingsScreen`）**：
   - 外观与阅读、坚果云同步（明确展示「已连接，应用密码已保存」、同账号留空可直接同步、断开同步保留离线书）、思源笔记配置（默认 `http://127.0.0.1:6806`、Token、测试连接、唤起思源）、AI 接口配置（OpenAI 兼容 / Gemini 原生切换、Base URL、Key、模型、测试连接）、本机诊断与版本号。
7. **返回键栈管理**：
   - 注册 `window.__folioHandleBack`，按浮层优先级逐层关闭（重名/编辑弹窗 → 原文引用抽屉 / AI 对话抽屉 / 目录 / 排版 / 检索 → 阅读页返回书架 → 退出应用）。
8. **验证**：确保 `mobile/web` TypeScript 类型检查与 Vite 生产构建 0 错误，完成后向 Coordinator 汇报。
```

---

### 2.5 Worker `mobile-qa`（阶段 2 合入后启动，`workspace: "inherit"`）

```markdown
你是 `mobile-qa`，负责对已合入 `feat/folio-mobile` 的桌面端同步升级与 Folio Android 手机版执行端到端自动化验证、安全红线审计、模拟器原生验证与真机验收准备。

【必读上下文】
- `MOBILE_PRD_AND_SWARM_SPEC.md`（重点第 4、6 节全部验收门禁）
- `AGENTS.md`

【可修改范围】
- `mobile/tests/**`
- `scripts/verify-mobile-ui.mjs`
- 如发现小范围缺陷，可精准记录复现步骤报给 Coordinator 或在获授权后直接修复并补回归测试。

【验收检查清单（必须全部给出实测命令与结果）】
1. **双端编译与单测**：
   - `npm run typecheck && npm test`
   - `cargo test --manifest-path src-tauri/Cargo.toml`
   - `npm run mobile:test`
   - `npm run mobile:build:web`
   - `npm run mobile:android`（核查输出 APK 与 `dist/mobile/android-build.json`）
2. **APK 安装结构与安全校验**：
   - 确认 `resources.arsc` 为未压缩 `STORE` 且通过 4 字节对齐；
   - 确认 `apksigner verify` 通过、Web 资源路径全为正斜杠、`<queries>` 包含 `org.b3log.siyuan`、`network_security_config.xml` 未全局开放明文 HTTP；
   - 确认签名密钥位于 `%LOCALAPPDATA%\Folio\mobile-signing\` 且未进入 Git 跟踪。
3. **移动端 Web UI 端到端回归（390×844 视口）**：
   - 编写并运行 `scripts/verify-mobile-ui.mjs`，覆盖：写味糖/浅白/深色切换、书架分组与完结、单卡左右切卡与标题固定上方、引用开关与底部 65% 原文抽屉、`foliate-js` 滚动与翻页及三色高亮、思源发送 4 状态与失联唤起引导、AI 3 作用域流式/中断与无 Key 只读降级、返回键逐层关闭。
4. **安全红线静态扫描**：
   - 全仓检索确认零 `agy -p` / `agy.exe -p`、零 `acp_token.json` / OAuth 访问、零明文密码/Token/Key 落盘、未修改旧版 `koodo-reader` 与 `src-tauri/migrations/0001_init.sql`。
5. **Android 模拟器实机级冒烟**：
   - 启动本地 Android 模拟器安装 `dist/mobile/Folio-Mobile-*.apk`，验证冷启动、状态栏/底部手势区无遮挡、切换主题系统栏跟随、离线书架与单卡/原文渲染正常，保存截图到 `.mobile-qa/`（不提交入库）供人工审阅。
6. **输出最终验收报告**：按门禁逐条给出通过/阻塞结论及面向 Android 真机的最终核验步骤。
```

---

## 3. 验收完成后的合入与发版提醒

- 按 `AGENTS.md` 规范：
  1. 确认全量测试与真机核验通过后，将 `feat/folio-mobile` 合并回 `main` 并清理临时分支/worktree；
  2. 若桌面端 Folio 有同步功能更新，同步更新 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 版本号、打标签推送，并通过 `npm run build:desktop` + `scripts/deploy-folio-d.ps1` 部署至目标安装目录；
  3. 手机端签名 APK 位于 `dist/mobile/Folio-Mobile-<版本号>.apk`，可直接安装至 Android 手机，与旧版客户端并行运行。
