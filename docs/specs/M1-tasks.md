# Milestone 1 模块化任务拆分（Codex 派发清单）

每个任务包均自包含、可独立编译与跑通自动化测试，按顺序依次派发给 Codex 执行，主控在每包完成后核验 `git diff` 并运行测试。

## Task M1-1：仓库清理、共享契约与 Python FastAPI 核心服务
- **范围**：
  1. 清理早期单进程原型文件（`src/`、`ui/`、`test/`、`scripts/`、`ARCHITECTURE.md`、`package.json`、`package-lock.json`），保留 `拾答-产品需求与系统设计开发文档-v0.1.md`、`.gitignore`、`AGENTS.md`、`docs/`。
  2. 建立根 `package.json`（npm workspaces：`packages/*`, `apps/*`）与更新 `.gitignore`（忽略 `.venv/`、`__pycache__/`、`dist/`、`node_modules/`、`*.sqlite*` 等）。
  3. 创建 `contracts/`：共享协议版本、错误码、命令/事件信封 TypeScript 类型与 JSON 契约定义。
  4. 创建 `services/core/`（Python 3.11 + `uv`）：
     - `pyproject.toml`（FastAPI, Uvicorn, Pydantic v2, pytest, httpx, websockets 等）
     - `storage/`：SQLite WAL 单写者、Schema 迁移、启动崩溃恢复（`REC-01`）
     - `sessions/`：会话协调器、命令幂等回执（`IPC-01`）、事件游标与快照（`IPC-02`）
     - `interview/`：手动问题、问题修订版本、回答尝试、幂等取消、本地模拟流式回答生成器（用于 M1 端到端测试与无密钥演示）
     - `api/`：FastAPI HTTP 路由 + Bearer Token 鉴权 + WebSocket `/v1/events` + stdout 启动握手
     - `tests/`：完整 `pytest` 自动化测试覆盖 `IPC-01`, `IPC-02`, `REC-01`、鉴权拒绝、版本与终态保护。
- **退出条件**：`cd services/core && uv run pytest` 全绿。

## Task M1-2：共享富文本回答渲染包（`packages/answer-view`）
- **范围**：
  1. 创建 `packages/answer-view/`（TypeScript + React + Vite/tsc + Vitest）。
  2. 实现安全解析与清洗管线：支持 Markdown、HTML 整页、HTML 片段、MD+HTML 混排、纯文本，严格 XSS 清洗（`DOMPurify` + 白名单规则），区分正文排版与代码源码（`FMT-01`, `FMT-02`, `FMT-05`）。
  3. 实现 `<AnswerView />` 组件：流式增量稳定更新、代码块语法高亮/折行/单块纯代码复制、宽表格与代码块独立横向滚动、「查看原文」切换、版本隔离（`FMT-03`, `FMT-04`, `FMT-06`, `FMT-07`）。
  4. 实现 `extractPlainText()` 纯文本导出辅助函数。
  5. 编写全面 `Vitest` 自动化测试覆盖 `FMT-01` ~ `FMT-07`。
- **退出条件**：`npm --workspace=@shida/answer-view test` 与 `typecheck`/`build` 全绿。

## Task M1-3：Electron 桌面壳、窗口隐私/热键与 AR 布局工作台（`apps/desktop`）
- **范围**：
  1. 创建 `apps/desktop/`（Electron + Vite + React + TypeScript + Vitest）。
  2. 主进程模块：单实例锁、`WindowManager`（内容保护、布局模式、工作区校正、显隐与穿透）、`HotkeyManager`（注册与冲突上报、防连发）、托盘恢复菜单、`CoreSupervisor`（托管 `services/core` 进程、私有 Token 传入、stdout 握手、健康检查与退出清理）。
  3. Preload 白名单安全桥（`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`）。
  4. Renderer 视图：AR 风格六项主导航、首页历史与详情回看、面试准备与预检页、实时合并工作台（三栏/两栏自适应、精简卡、折叠条、常用工具栏、最近三题切换、固定/编辑/重答/停止、集成 `@shida/answer-view`）、设置页状态面板（热键冲突、内容保护、本机服务状态）。
  5. 编写 `Vitest` 自动化测试覆盖 `WindowManager`、`HotkeyManager`、布局状态机与核心 UI 交互（`WIN-01/02/04/05/06`, `UI-01~04`），并验证完整构建。
- **退出条件**：`npm test`、`npm run typecheck`、`npm run build` 全绿，且可实际启动 Electron 桌面端联调本地 Python 服务。
