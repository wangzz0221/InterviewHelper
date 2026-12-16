# AGENTS.md — 拾答（Shida）工程约束与编码规范

本文件是本仓库所有编码代理（含 Codex CLI）与开发者的硬性工程约束。任何代码改动均须严格遵守本文件与 `docs/specs/` 下的对应里程碑 Spec。

## 1. 架构红线（不可破坏）

1. **双进程职责分离（Q24）**：
   - `apps/desktop/`（Electron + React + TypeScript）：仅负责窗口管理、内容保护、全局热键、鼠标穿透、托盘/单实例、截图协调、子进程托管、只读手机投影和 UI 展示。
   - `services/core/`（Python 3.11 + `uv` + FastAPI + SQLite）：唯一的业务状态协调者与 SQLite 单写者。仅监听 `127.0.0.1` 动态端口，使用每次启动随机生成的短期启动凭据（Bearer Token）鉴权。
   - `contracts/`：桌面端与 Python 服务共享的 JSON Schema / TypeScript 类型 / 错误码与事件头定义。不放可写业务状态。
   - `packages/answer-view/`：前端共享的 Markdown / HTML / 混排富文本回答渲染包。不发起网络请求、不调用桌面 IPC、不执行回答中的任何脚本。
2. **安全与隐私边界**：
   - Renderer 进程严格开启 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，仅通过 `preload` 白名单 IPC 与主进程通信。
   - 严禁将启动凭据、API 密钥、敏感文件路径写入命令行参数、URL Query、普通日志或 Renderer 状态。
   - 严禁在 `packages/answer-view` 中使用未过滤的 `dangerouslySetInnerHTML` 直接插入原始响应；所有 HTML 必须经过严格白名单清洗（禁止 `<script>`、`<iframe>`、`<object>`、`<form>`、内联 `on*` 事件、`javascript:` 协议、外部图片自动加载、任意 `style`）。
   - 所有数据库查询必须使用参数化 SQL，严禁拼接用户输入。
   - 隐藏窗口、鼠标穿透、紧急停止必须在 Electron 主进程本地立即生效，**严禁等待 Python 服务或云端模型响应**。
3. **版本与幂等原则**：
   - 业务命令携带 `commandId`，同一 `commandId` + 相同参数返回原回执；相同 `commandId` + 不同参数返回 `409 CONFLICT`。
   - 回答流事件绑定 `(questionId, questionRevision, answerVersionId, taskId, deltaSeq)`；终态（`completed`/`cancelled`/`timeout`/`superseded`/`truncated`/`failed`/`interrupted`）不可被迟到事件反向覆盖。
   - 每次服务重启生成新的 `serviceEpoch`，绝不自动恢复录音、截图、手机分享或补发收费云请求。

## 2. 技术栈与包管理

- **Python 侧（`services/core/`）**：
  - Python 3.11 + `uv`（`pyproject.toml` + `uv.lock`）。
  - Web 框架：FastAPI + Uvicorn + Pydantic v2。
  - 数据库：SQLite（WAL 模式，外键开启，单一写入口，版本化迁移）。
  - 测试：`uv run pytest`。
- **前端与桌面侧（根目录 workspace + `packages/answer-view/` + `apps/desktop/`）**：
  - Node.js + npm workspaces + TypeScript（严格模式 `strict: true`）。
  - 前端构建：Vite + React 19 + TypeScript + Electron。
  - 单元测试：`Vitest`（`npm test`）。

## 3. 编码与注释规范（强制）

1. **代码风格**：
   - Python 严格遵循 **Google Python Style Guide**（含类型标注、Google 风格 Docstring、`snake_case` 函数/变量、`PascalCase` 类）。
   - TypeScript / React 严格遵循 **Google TypeScript Style Guide**（严禁隐式 `any`，组件与 Hook 模块化拆分，禁止单文件上千行大杂烩）。
2. **简体中文详细注释**：
   - 所有模块的文档注释（Docstring / JSDoc）、关键算法、状态机转换、安全边界和复杂逻辑的行内注释**必须使用简体中文**，说清楚“为什么这样做”和边界条件。
3. **模块化与可测试性**：
   - 业务逻辑必须与 Electron API / FastAPI 路由解耦，核心状态机、协议校验、HTML 清洗与渲染逻辑必须可脱离 GUI 独立运行单元测试。

## 4. 交付与验收铁律

1. 每次任务完成后必须实际运行对应模块的自动化测试与类型检查/构建，确保全部通过（退出码 0）。
2. 不得伪造测试结果、不得跳过失败用例、不得把未实测的平台特性标为“已通过”。
3. 改动后保持目录整洁，禁止提交临时缓存、`.db` 测试产物、`__pycache__` 或凭据文件。
