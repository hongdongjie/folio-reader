# Folio Agent 工作指南

## 1. 目录边界

- **开发源码仓库**：当前仓库根目录（远端：`https://github.com/hongdongjie/folio-reader`）。
- **二进制安装目录**：通过 `scripts/deploy-folio-d.ps1`（可用 `-InstallDir` 或 `$env:FOLIO_INSTALL_DIR` 指定）输出的目录，仅存放 `Folio.exe`、`icon.ico`、`release-info.json` 及 `previous/` 回退备份。**严禁在安装目录初始化 Git、手工复制替换 `.exe` 或跳过部署校验。**
- 本项目与旧版 Koodo Reader 源码及运行目录完全隔离。

## 2. Git 管理规范

- **短分支开发**：新功能与修复从 `main` 切出短分支（`git switch -c feat/<主题>` 或 `fix/<主题>`），验证通过后合并回 `main` 并 `git push origin main`。
- **及时清理**：分支或 worktree 合并进 `main` 后，及时清理临时 worktree（`git worktree remove` + `git worktree prune`）并删除已合并分支（`git branch -d`），保持仓库整洁。
- **提交前校验**：
  - 前端/通用改动提交前必须通过 `npm run typecheck && npm test`。
  - 涉及 `src-tauri/` Rust 代码改动时，同步通过 `cargo test --manifest-path src-tauri/Cargo.toml`。
- **原子提交与提交信息**：按主题拆分为独立提交，使用 Conventional Commits（`feat:` / `fix:` / `refactor:` / `test:` / `docs:` / `chore:`），不混杂无关改动。
- **工作区保护与防误提交**：
  - 修改前先查看 `git status`，保留用户现有未提交改动，不擅自回滚或覆盖。
  - 严禁将 `.env*`、凭据/密钥、SQLite 数据库（`*.db` / `*.sqlite*`）、构建产物（`dist/`、`src-tauri/target/`、`src-tauri/gen/`）及临时日志提交入库。

## 3. 构建、发版与部署同步

- **构建命令**：桌面发行版统一使用 `npm run build:desktop`（调用 `tauri build --no-bundle` 并内嵌最新前端资源），禁止用裸 `cargo build --release` 替代发版构建。
- **先提交打标签，再部署安装**：
  1. 确认所有改动已提交至 `main` 且工作区干净。
  2. 发版时同步更新 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 版本号，打附注标签并推送：
     ```powershell
     git tag -a v<版本号> -m "Folio v<版本号>"
     git push origin main --follow-tags
     ```
  3. 执行 `npm run build:desktop` 后，运行 `scripts/deploy-folio-d.ps1` 部署至目标安装目录。
  4. 核对安装目录下 `release-info.json` 中的 `gitCommit` 与当前 `HEAD` 一致，确保生产运行版本可精确追溯与回退。
- **不绕过部署检查**：`scripts/deploy-folio-d.ps1` 的前端主包内嵌校验与隔离启动校验失败时应定位修复原因，不得绕过检查。

## 4. 安全与契约红线

- **反重力（Antigravity）合规边界**：
  - 严禁读取、提取、复制、刷新或转发反重力 OAuth 令牌、`acp_token.json` 或系统凭据；严禁拉起 `agy acp --login` 拦截授权链接；严禁修改/绕过官方 `agy` 运行时、直连 Google 内部接口、改装为纯模型反代或将电脑端 `agy.exe acp` 暴露成网络服务；严禁多人共享或池化个人订阅。
  - Google 最新条款（`https://antigravity.google/terms`）已明确允许运行未修改官方 `agy.exe` 的公开接口（含 `agy.exe acp` 与 `agy -p` 无头模式）。Folio 应用内交互功能继续由用户触发并通过官方标准 `agy.exe acp` 在受限目录执行；如在个人脚本或低频任务中调用 `agy -p`，应控制频率并避免无人值守高频轮询或并发刷量。
- **旧库迁移红线**：对 `Koodo AI Reader` 生产目录及 `books.db` 严格只读（先拷贝隔离副本再读取），严禁修改或删除旧数据。
- **冻结契约**：涉及 `src-tauri/migrations/0001_init.sql`、`src/contracts/*`、`src-tauri/src/contracts.rs`、`src/styles/tokens.css` 的改动须保持前后端字段与序列化格式一致，并同步更新契约测试。详见 `ARCHITECTURE.md`。
