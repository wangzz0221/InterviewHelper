# Milestone 1（D1a + D1b + AnswerView）规格说明书

> **依据**：`拾答-产品需求与系统设计开发文档-v0.1.md`（Q1–Q27 已确认）与本轮 GrillMe 决策。
> **目标**：完成从旧原型到新双进程架构的正式落地，交付「窗口隐私与热键可控 + Electron 托管 FastAPI + 最小会话内核与事件回放 + Markdown/HTML 安全富文本渲染」的完整闭环，并全部配备自动化测试与人工验收路径。

---

## 1. 系统架构图

```mermaid
flowchart TB
    subgraph Desktop["apps/desktop (Electron + React + TypeScript)"]
        Renderer["Renderer: AR 式六项导航 / 面试准备预检 / 实时工作台"]
        AnswerView["packages/answer-view: MD + HTML 安全流式渲染引擎"]
        Preload["Preload: 受限白名单 IPC 桥 (contextIsolation)"]
        Main["Main Process: 单实例 / WindowManager / 全局热键 / 托盘 / 紧停"]
        Supervisor["CoreSupervisor: Python 子进程托管与私有通道握手"]
        Renderer --> AnswerView
        Renderer <--> Preload
        Preload <--> Main
        Main --> Supervisor
    end

    subgraph Contracts["contracts/ (共享协议与错误码)"]
        Schema["Command / Event / Runtime / ErrorCode 契约"]
    end

    subgraph Core["services/core (Python 3.11 + uv + FastAPI)"]
        API["FastAPI (127.0.0.1 动态端口 + Bearer Token)"]
        WS["WebSocket 事件流 (/v1/events) + 快照恢复"]
        Coord["SessionCoordinator: 命令去重 / 状态机 / 代次隔离"]
        Sched["AnswerScheduler: 手动问题 / 任务取消 / 终态保护"]
        Store["SQLiteWriter: WAL 单写者 + Schema 迁移"]
        DB[("SQLite (受管数据目录)")]
        API --> Coord
        WS --> Coord
        Coord --> Sched
        Coord --> Store
        Sched --> Store
        Store --> DB
    end

    Supervisor <-->|启动握手: 端口/协议版本/serviceEpoch| API
    Main <-->|HTTP 命令 + WS 事件流 (回环鉴权)| API
    Main <--> WS
    Contracts -.-> Desktop
    Contracts -.-> Core
```

---

## 2. 简要安全审计（Security-First）

| 风险域 | 潜在威胁 | M1 强制缓解措施 |
|---|---|---|
| **XSS / 恶意 HTML 注入** | 模型返回或历史导入的 HTML 含 `<script>`、`<img onerror>`、`javascript:` 链接、内嵌 `<iframe>` 或恶意样式，在 Electron 中触发脚本执行或信息外泄 | `packages/answer-view` 采用 AST/白名单过滤链（如 `marked` + `DOMPurify` 严格白名单配置），禁止脚本、事件处理器、表单、内联样式与自动远程资源加载；代码块与源码示例强制纯文本节点渲染；Electron 开启严格 CSP 与 `sandbox: true` |
| **本地回环接口越权** | 本机其他进程或浏览器恶意页面访问 FastAPI 回环端口，窃取会话或触发命令 | 仅监听 `127.0.0.1` 随机端口；每次启动由主进程生成 32 字节随机 Token 经标准输入/私有环境变量（非命令行参数）传入子进程，所有 HTTP/WS 请求必须校验 `Authorization: Bearer`（或 WS 首帧/头鉴权）；禁止宽泛 CORS |
| **Electron IPC 提权** | Renderer 越权读取任意本地文件、执行系统命令或直接接触密钥 | 强制 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；Preload 仅暴露具名白名单方法，不暴露 `ipcRenderer` 原始对象或任意路径参数 |
| **SQL 注入与数据损坏** | 问题文本、修订内容注入破坏 SQLite 或并发写入锁库 | 全部使用参数化 SQL；Python `SQLiteWriter` 为唯一写者，开启 WAL 与外键约束；启动时自动对上次异常中断会话做状态标记 |
| **隐私泄露与失控采集** | 热键失效或后端卡死导致无法隐藏窗口或停止任务；重启后自动恢复旧采集 | 隐藏、鼠标穿透、紧急停止在主进程本地优先执行（不等待后端）；紧停同时向后端发送取消并推进 `serviceEpoch`/清理状态；重连或重启绝不自动恢复采集或补发任务 |

---

## 3. 模块边界与详细规格

### 3.1 `contracts/` 共享契约
- `protocol.ts` + `protocol.json`（或统一 JSON 定义供 TS 与 Python 共享校验）：
  - `PROTOCOL_VERSION = "1.0"`
  - 错误码枚举：`OK`, `INVALID_ARGUMENT`, `UNAUTHORIZED`, `CONFLICT`, `NOT_FOUND`, `SESSION_NOT_ACTIVE`, `TASK_CANCELLED`, `INTERNAL_ERROR`
  - 运行时状态 `RuntimeInfo`：`protocolVersion`, `serviceEpoch`, `schemaVersion`, `status`, `capabilities`
  - 统一命令信封：`commandId`, `type`, `sessionId?`, `expectedVersion?`, `payload`
  - 统一事件信封：`schemaVersion`, `serviceEpoch`, `eventId`, `sessionId`, `committedSeq?`, `occurredAt`, `type`, `payload`
  - 终态枚举：`completed`, `cancelled`, `timeout`, `superseded`, `truncated`, `failed`, `interrupted`
  - 内容格式枚举：`markdown`, `html`, `mixed`, `text`, `auto`

### 3.2 `services/core/`（Python 3.11 + `uv` + FastAPI）
1. **启动与握手（D1a）**：
   - 支持 CLI 参数指定 `--data-dir` 与 `--port 0`（动态端口）；Token 通过环境变量 `SHIDA_CORE_TOKEN` 或 stdin 传入，**不通过命令行参数传递**。
   - 绑定 `127.0.0.1` 后向 stdout 输出单行 JSON 握手信号：`{"event":"ready","host":"127.0.0.1","port":...,"protocolVersion":"1.0","serviceEpoch":"...","schemaVersion":1}`。
   - 启动时执行 SQLite 迁移，并将上次遗留的 `active` 会话或未终态任务标记为 `interrupted`（满足 `REC-01`）。
2. **HTTP & WebSocket 接口（§16.5）**：
   - `GET /v1/runtime`：返回 `RuntimeInfo`（需 Bearer Token 鉴权）。
   - `POST /v1/commands`：统一命令入口，支持：
     - `Session.Preflight`：校验场景与配置，返回可用能力、阻断项与警告。
     - `Session.Start`：创建唯一活动会话（若已有活动会话返回 `CONFLICT`），返回会话快照。
     - `Session.End`：正常结束会话，标记未决任务并归档，返回本地基础摘要。
     - `Session.EmergencyStop`：立即取消活动任务、结束/中止活动会话并记录事件。
     - `Question.Ask`：手动提交问题（支持 `contentFormat`、可选本地模拟流式回答用于 M1 闭环联调与测试），创建 `question`、`question_version(rev=1)`、`answer_version(attempt=1)` 与 `answer_task`。
     - `Question.Edit`：修订已有问题，生成新的 `question_version(rev+1)` 与新回答尝试，不增加题数。
     - `Answer.Cancel`：幂等取消指定回答任务；若已终态则返回当前终态不覆写。
     - `Answer.Retry`：基于同一 `question_version` 创建新的 `answer_version(attempt+1)`。
   - `GET /v1/sessions` / `GET /v1/sessions/{session_id}/snapshot`：查询历史会话列表与指定会话的一致性快照（含当前 `committedSeq`、问题、版本、回答尝试与事件游标）。
   - `WS /v1/events`：按 `sessionId` 与可选 `afterSeq` 订阅事件；支持增量补齐与断号提示重取快照（满足 `IPC-02`）。
3. **命令幂等与事务（`IPC-01`）**：
   - `command_receipts` 表按 `command_id` 唯一索引：同 `command_id` + 同规范化参数摘要 → 返回原回执；同 `command_id` + 不同参数摘要 → 返回 `409 CONFLICT`。
   - 迟到增量或完成事件不得覆盖已取消/已终态的回答版本。

### 3.3 `packages/answer-view/`（共享富文本渲染包）
严格覆盖 `FMT-01` ~ `FMT-07`：
1. **格式支持**：
   - Markdown（标题、段落、粗斜体、删除线、引用、分隔线、嵌套列表、任务列表只读、行内代码、GFM 表格、围栏代码块）。
   - HTML 整页（仅提取 `<body>` 正文语义，剥离 `<head>`/`<title>`/`<style>`/`<script>`）与 HTML 片段。
   - Markdown + HTML 混排（如 Markdown 粗体结论 + HTML 表格 + Markdown 代码块，保持原序）。
   - 纯文本与异常格式降级（`a < b`、`List<T>` 保留尖括号与泛型，不丢失文字）。
2. **源码 vs 排版边界（`FMT-02`）**：
   - 正文中的 `<strong>先说结论</strong>` 渲染为粗体；
   - 行内代码 `` `<strong>先说结论</strong>` `` 与围栏代码块（含 ` ```html `）按字面源码展示并支持语法高亮，单块复制只复制纯代码文本（不含围栏、行号、按钮文案）。
3. **流式稳定与安全过滤（`FMT-03`, `FMT-05`, `FMT-07`）**：
   - 提供纯函数解析与清洗管线 `renderAnswerContent(sourceText, contentFormat)`，以及受控 React 组件 `<AnswerView />`。
   - 支持「排版视图 / 查看原文」切换、纯文本导出 `extractPlainText()`、代码块折行切换与单块复制、宽表格/长代码仅块内横向滚动。
   - 严格过滤 XSS 载荷（`<script>`、`onerror`/`onclick`、`<iframe>`、`<form>`、`javascript:`、`file:` 伪造本地链接、自动外链图片）。
   - 绑定 `answerVersionId`，旧版本异步任务结果绝不覆盖新版本展示。

### 3.4 `apps/desktop/`（Electron + Vite + React + TS）
严格覆盖 `WIN-01/02/04/05/06`、`UI-01/02/03/04`：
1. **主进程（`apps/desktop/src/main/`）**：
   - 单实例锁（`app.requestSingleInstanceLock()`），二次启动聚焦已有窗口。
   - `WindowManager`：单业务窗；创建后立即调用 `setContentProtection(true)` 并记录状态；支持普通窗口、悬浮工作台（宽窗三栏/窄窗两栏）、精简回答卡（约 520×540）、折叠条（紧凑状态条）；支持真实 `hide()/show()`、**区域级鼠标穿透**（开启穿透时正文区域透过鼠标点击/滚轮给下层应用，顶部工具条保留可交互热区，鼠标移入工具条自动恢复可点、可直接点击「穿透开」关闭穿透，离开工具条恢复穿透，同时保留热键与托盘兜底）、外接屏拔出后的有效工作区坐标校正。
   - **外观主题与透明度**：支持黑 / 白两套主题与背景表面透明度调节（`transparent: true` 无边框窗口），**默认黑色半透明**，透明度仅调节表面背景 alpha 而不降低文字对比度，偏好持久化到本地。
   - **工作台最近问题与分段选句生成**：最近问题切换条以 `题号. 问题前若干字符` 展示（悬停看完整题面）；左侧面试官转写区支持多段转写点击多选并点击「生成问答（N）」合并提交为一道问题（M1 在 D2 真实 ASR 接入前提供可注入的模拟分段句用于完整交互验收）。
   - `HotkeyManager`：注册全局热键（`Ctrl+Shift+H` 隐藏/显示、`Ctrl+Shift+I` 穿透切换、`Ctrl+Alt+X` 紧急停止并隐藏、`Ctrl+Alt+M` 折叠/展开），**注册失败绝不静默**，返回冲突状态供 UI 与托盘展示；防按住连发抖动（debounce/去重）。
   - 系统托盘：始终提供「显示拾答」「恢复可点」「紧急停止」「退出」入口。
   - `CoreSupervisor`：拉起 `uv run`（或指定 Python 可执行文件）启动 `services/core`，通过 stdout 握手拿到动态端口与 `serviceEpoch`，健康检查、异常退出标记降级、正常退出时有序终止子进程。
2. **Preload 桥（`apps/desktop/src/preload/`）**：
   - 仅暴露 `window.shida` 类型化白名单 API（窗口控制、热键状态、运行时状态、会话/问题/回答命令、事件订阅与取消订阅）。
3. **React 视图（`apps/desktop/src/renderer/`）**：
   - 沿用 ApexReply 六项左侧导航骨架：**首页（面试记录） / 面试包 / 面试准备 / 笔试 / 知识库 / 设置**（220px 浅灰蓝侧栏 + 白色内容区 + 42px 顶部状态栏，不增加第七个一级菜单）。
   - **首页**：展示历史会话列表、空态引导（「去准备面试 / 无资料快速开始」）、进入会话详情回看（使用 `<AnswerView />`）。
   - **面试准备页**：同页展示场景选择（通用面试）、设备/服务预检结果、外发范围说明、底部固定「运行预检」「开始面试」按钮。
   - **实时工作台（合并单窗）**：
     - 顶部常驻工具栏：时长、后端连接状态、快捷按钮（全屏截图占位提示、隐藏、穿透状态、布局切换、紧急停止、结束面试），按钮与热键走同一主进程路径。
     - 宽窗默认三栏（左：对方转写占位/时间线；中：当前问题 + 最近三题切换 + 编辑/重答/固定 + `<AnswerView />` 回答区 + 手动提问输入框；右：本人转写栏，可收起）。
     - 窄窗或收起本人栏自动切换两栏，保留当前题、草稿、滚动位置与固定状态。
     - 支持精简回答卡与折叠条切换，切换不丢失会话状态。
   - **其余导航页（面试包 / 笔试 / 知识库 / 设置）**：在 M1 阶段提供清晰的骨架页与状态说明（如设置页展示本机服务状态、协议版本、热键注册状态与内容保护状态），为 D2–D6 预留扩展点。

---

## 4. M1 自动化测试与人工验收映射

| 验收编号 | 验证方式 | 核心断言 |
|---|---|---|
| `IPC-01` | Python `pytest` | 相同 `commandId` 同参幂等返回原回执；同 `commandId` 异参返回 `409 CONFLICT` |
| `IPC-02` | Python `pytest` | 事件 `committedSeq` 递增、断号检测、快照一致性、新 `serviceEpoch` 隔离 |
| `IPC-03` | Python `pytest` + Desktop `Vitest` | 紧停立即执行本地隐藏与任务取消，不等待慢响应 |
| `REC-01` | Python `pytest` | 模拟崩溃重启后，遗留活动会话与未完成任务标为 `interrupted`，不自动重发 |
| `FMT-01` ~ `FMT-07` | AnswerView `Vitest` | MD/HTML/混排/纯文本、源码 vs 排版、流式分片、XSS 拦截、纯文本提取、版本防串台全覆盖 |
| `WIN-01/02/04/05/06` | Desktop `Vitest` + 人工实测 | 窗口显隐状态机、热键冲突上报、外接屏越界校正、紧停清理、穿透切换 |
| `UI-01/02/03/04` | Desktop `Vitest` + 人工实测 | 六项导航、预检流转、三栏/两栏/精简/折叠切换不丢状态与草稿 |
