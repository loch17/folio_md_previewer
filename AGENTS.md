# AGENTS.md — Folio (`folio_md_previewer`) 维护与开发指南

> 本文件供在 `E:\agentSessionsGeneral\folio_md_previewer` 工作区启动新会话的 AI Agent 快速对齐项目架构、前端/Rust 技术约定、图标与打包规范以及常用测试验证命令。

---

## 1. 项目概览

- **项目名称**：**Folio**（主工作台）与 **Folio Slip**（常驻置顶速记窗），前身为从 `E:\EdgeAI_Learning\projects\md_previewer` 迁移独立出来的本地优先（offline-first）Typora 级 Markdown 工作台与 Tauri v2 桌面应用。
- **核心架构**：
  - **零构建纯静态前端（No Bundler / No ES Modules at Runtime）**：HTML + CSS + 原生 IIFE JS 模块，配合预打包在 `vendor/` 下的离线第三方库（`marked`、`DOMPurify`、`highlight.js`、`KaTeX`、`Mermaid`、`CodeMirror 6` 捆绑包 `cm6-live.min.js`）。
  - **双模运行**：
    1. **独立桌面端（Tauri v2 + Rust）**：入口 [main.rs](src-tauri/src/main.rs) + 文件后端 [workspace.rs](src-tauri/src/workspace.rs)，使用自定义协议 `mdraw://` 访问本地图片，支持系统托盘休眠释放内存。
    2. **本地 HTTP 开发/浏览器模式**：[server.py](server.py)（纯 Python 标准库 REST API + 静态资源服务，可通过 [start.ps1](start.ps1) / [start.bat](start.bat) 启动）。

---

## 2. 目录结构与关键文件

```text
E:\agentSessionsGeneral\folio_md_previewer\
├── AGENTS.md                 # 本项目入口规范
├── index.html                # 主工作台页面 (Folio)
├── nano.html                 # 悬浮速记窗页面 (Folio Slip)
├── launcher.html             # 启动工作区选择器 (Folio — Workspace Launcher)
├── favicon.svg               # 网页端固定 G1 图标 (#313131 / #A0A0A0 / #FEFEFE)
├── server.py                 # 本地 HTTP 服务（开发调试 & 浏览器模式）
├── parser.test.js            # Markdown 解析器单元测试 (Node)
├── server_test.py            # HTTP API 安全/CRUD 单测 (Python)
├── start.ps1 / start.bat     # 浏览器开发模式快捷启动脚本
├── js/
│   ├── api.js                # 统一后端客户端（自动路由 Tauri IPC 或 HTTP REST）
│   ├── parser.js             # marked + KaTeX + DOMPurify + highlight.js + Mermaid + data-source-line
│   ├── cm6-live-plugin.js    # CodeMirror 6 Hybrid Live Preview（含视口行号精确读取）
│   ├── editor.js             # 编辑器控制器 + 共享分段同步滚动引擎 createSplitScrollSync
│   ├── themes.js             # 7 套预设主题 + 4 板块独立配色 + 排版设置
│   ├── app.js                # 主工作台编排（文件树/大纲/搜索、/命令面板、Preferences、Zen 模式）
│   ├── nano.js               # Folio Slip 控制器（Compact 折叠条、预设尺寸、Pinned、Live/Read/Split）
│   └── launcher.js           # 启动工作区选择 & Workbench/Slip 启动模式控制
├── styles/
│   ├── themes.css            # 主题 CSS Token（--panel-bg/fg/border/accent/on-accent 等）
│   ├── main.css              # 主工作台样式（含 Zen 模式、SVG 图标按钮）
│   ├── markdown.css          # 排版、GitHub Alerts、CM6 Live Preview 样式
│   ├── nano.css              # Folio Slip 浮窗样式
│   └── launcher.css          # 启动器界面样式
├── vendor/                   # 离线第三方库（严禁联网 CDN）
├── src-tauri/
│   ├── Cargo.toml            # package = "folio", bin = "Folio"
│   ├── tauri.conf.json       # com.edgeai.folio, NSIS installMode="both", installerIcon
│   ├── build.rs              # 构建前同步前端文件至 src-tauri/dist 并监控 icons/* 变更
│   ├── capabilities/default.json  # 授权窗口列表: ["main", "nano", "launcher"]
│   ├── icons/                # 固定 G1 多分辨率图标 (32x32.png, 128x128.png, icon.ico)
│   └── src/
│       ├── main.rs           # Tauri IPC、启动器、持久化 prefs.json、托盘与休眠逻辑
│       └── workspace.rs      # 安全路径解析、目录树、原子读写、全文检索与图片上传
└── dist/                     # 打包输出目录（gitignored）
    ├── Folio.exe             # Release 便携主程序
    └── Folio_2.1.0_x64-setup.exe  # Windows NSIS 安装包
```

---

## 3. 核心架构与不可破坏约定

1. **禁止使用浏览器运行时 ES Modules (`import`/`export`)**：所有 `js/*.js` 必须通过 `<script src="...">` 全局命名空间（`MdApi`、`MdParser`、`MdCm6Plugin`、`MdEditor`、`MdThemes`、`MdApp`、`MdNano`）加载，保持 `file://` 与桌面离线包直接可用。
2. **Windows WebView2 创建窗口命令必须为 `async fn`**：在 [main.rs](src-tauri/src/main.rs) 中凡是调用 `WebviewWindowBuilder::build()` 的 `#[tauri::command]`（如 `api_open_nano`、`api_open_main_with_file`、`api_launch_session`），必须保持 `async fn` 并配合 `app.run_on_main_thread(...)`，否则 Windows WebView2 STA 会死锁导致白屏。
3. **新增 Tauri 窗口必须注册 Capability**：任何新 `WebviewWindow` 标签都必须在 [default.json](src-tauri/capabilities/default.json) `"windows"` 数组中声明（当前为 `["main", "nano", "launcher"]`），否则页面无法调用 `__TAURI__.core.invoke`。
4. **启动流、最大化与工作区持久化**：
   - 无显式路径/`--root`/`--slip`/`--tray` 参数启动时，首先居中打开 `launcher` 窗口；关闭未发起会话的初始启动器应干净退出进程。
   - 主窗口默认 `.maximized(true)` 适配桌面工作区（不遮挡任务栏）。
   - 启动器与 `api_switch_workspace` 均将最近工作区持久化至 `%APPDATA%\com.edgeai.folio\prefs.json`；本地前端设置仍兼容 `md_work_*` `localStorage` 键名以防升级丢失配置。
5. **分栏章节同步滚动（`createSplitScrollSync`）**：
   - CodeMirror 6 对视口外区域采用懒估算高度（lazy height map），**不要改回静态像素缓存方案**。
   - 保持 [editor.js](js/editor.js) 中 `createSplitScrollSync` 通过 CM6 实时视口行号 `getTopVisiblePosition()` 对照预览 `[data-source-line]` 插值，并在 `update.geometryChanged` 回调内进行二段收敛。
6. **Logo 固定规范**：
   - 全端（网页 Favicon、顶栏 `.brand-logo`、启动器 `.launcher-logo`、托盘与 `.exe`/安装包图标）统一采用固定 `G1` 几何网格折角图标：`#313131` 深炭灰页身（暗底附极淡 `16%` 外边缘提亮）、`#A0A0A0` 浅灰折角、`#FEFEFE` 圆角 `F`（上横右端与折角底边中点对齐，中横右端与竖折线对齐），不随主题变色。
7. **Cargo Target 目录**：
   - 构建 Rust 时统一将编译缓存放在 D 盘 SSD，避免占用 E 盘或仓库空间：
     `$env:CARGO_TARGET_DIR = "D:\EdgeAI\builds\md_previewer_target"`

---

## 4. 常用开发、测试与打包命令

### 4.1 语法与单元测试（每次提交前必跑）
```powershell
cd E:\agentSessionsGeneral\folio_md_previewer
$node = "D:\Develop\nodejs\node.exe"
$py = "D:\EdgeAI\.venv\Scripts\python.exe"

# 1. JS 语法检查
Get-ChildItem js\*.js | Where-Object { $_.Name -notlike '*.bundle.js' } | ForEach-Object { & $node --check $_.FullName; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }

# 2. 解析器与服务端单测
& $node parser.test.js
& $py server_test.py

# 3. Rust 单元测试
$env:CARGO_TARGET_DIR = "D:\EdgeAI\builds\md_previewer_target"
cargo test --manifest-path src-tauri\Cargo.toml --bins
```

### 4.2 启动本地 HTTP 服务（快速前端 / 浏览器调试）
```powershell
D:\EdgeAI\.venv\Scripts\python.exe E:\agentSessionsGeneral\folio_md_previewer\server.py --root E:\agentSessionsGeneral\folio_md_previewer --port 8766
```

### 4.3 构建 Release 与 Windows NSIS 安装包
```powershell
cd E:\agentSessionsGeneral\folio_md_previewer
$env:CARGO_TARGET_DIR = "D:\EdgeAI\builds\md_previewer_target"
Get-Process -Name '*Folio*' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
cargo tauri build -b nsis

# 更新交付目录 dist\
Copy-Item "D:\EdgeAI\builds\md_previewer_target\release\Folio.exe" "dist\Folio.exe" -Force
Copy-Item "D:\EdgeAI\builds\md_previewer_target\release\bundle\nsis\Folio_2.1.0_x64-setup.exe" "dist\Folio_2.1.0_x64-setup.exe" -Force
```

> 注：若原地覆盖 `dist\Folio.exe` 后本地资源管理器仍显示旧图标，属于 Windows `IconCache` 缓存未刷新，可发 `SHChangeNotify` 或按 `F5` 刷新视图，PE 资源本身已随编译更新。
