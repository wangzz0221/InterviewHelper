# Milestone 4（D4）截图与手撕代码解题 Spec

> 依据：《拾答-产品需求与系统设计开发文档-v0.1》§5.3、§8.4、§11.1、§12、§15.5、§16.5–16.6、§18.1（`VIS-01`~`VIS-07`、`UI-05`、`IPC-01`、`LLM-03`），以及 M4 需求澄清（GrillMe）确认的 4 项工程决策。

## 1. 已确认的产品与架构决策

1. **独立视觉模型槽位（`vision`）**：
   - 独立使用 M3.2 已落地的 `vision` DPAPI 密文槽（`vision.bin`）与 `Capability.VISION`，预设支持：
     - 通义千问视觉（`qwen`：`https://dashscope.aliyuncs.com/compatible-mode/v1`，默认模型 `qwen2.5-vl-72b-instruct` 或用户自定义如 `qwen-vl-max`）
     - DeepSeek 视觉（`deepseek`：`https://api.deepseek.com/v1`，默认模型 `deepseek-chat` / `deepseek-vl2` 等可编辑模型 ID）
     - 自定义 OpenAI Chat Completions 多模态兼容接口（`custom`，强制 `https://`）
   - 支持连通性探测（`POST /v1/providers/vision/probe`，发送 1×1 最小合成 PNG 测试多模态入参支持，避免把纯文本接口误判为视觉可用）。
   - 未配置视觉槽时，点击截图在取图前直接提示配置视觉模型，**绝不复用豆包 ASR 或默认纯文本回答槽密钥偷偷发图**（`LLM-03`）。
2. **本场视觉外发授权（`vision_cloud`）**：
   - 面试准备页（`Panels.tsx`）新增「本场允许截图外发至视觉模型（展示当前视觉接收方域名与模型）」勾选框；勾选后在 `Session.Start` 成功后自动写入本场 `Session.SetGrant(capability='vision_cloud', enabled=true)`。
   - 工作台内若未勾选即点击截图，工具栏下方弹出非模态本场授权确认条（「允许本场将截图发送至 `<host> (<model>)`？[开启本场直发] [取消]」）；开启后本场全程**单图直发、区域松手直发**，无任何图片预览、缩略图或二次确认弹窗；更换视觉服务地址或模型时自动递增/撤销旧授权并要求重新确认（`VIS-03`）。
3. **隐身友好的无遮罩区域框选（`VIS-01`、`WIN-06`）**：
   - 在当前选定的**目标显示器**上创建无边框、透明、置顶、跳过任务栏的选区窗口（`RegionSelectorWindow`），创建时立即执行 `setContentProtection(true)`。
   - 不使用传统全屏黑灰遮罩（防止不支持内容保护的采集端观察到整屏变暗），仅渲染细线十字准星与选区矩形边框（`1.5px` 半透明高亮边 + 尺寸角标）。
   - 松手后若选区宽高均 `>= 12` 逻辑像素，先销毁/隐藏选区窗，再按该显示器的 `scaleFactor` 换算物理像素裁剪该屏帧（绝不把整屏和坐标传给模型）；`Esc`、右键、空框、越界、主窗口隐藏（`Ctrl+Shift+H`）、紧急停止（`Ctrl+Alt+X`）或显示器断开时立即销毁选区窗，**不退回全屏、不增加队列张数、不发送**。
4. **单图直发、连续收集与手动忙待发仲裁（`VIS-02`、`VIS-07`）**：
   - **单图全屏（`Ctrl+Shift+F`）** / **单图区域（`Ctrl+Shift+A`）**：空闲或仅有 `auto` 回答运行中时，取图后直接提交 `POST /v1/visual-submissions`（若有 `auto` 运行中任务则原子标记为 `superseded`）。
   - **连续截图（`Ctrl+Shift+M`）**：点击即截取第 1 张并进入「连续收集中（`1/4`）」，**即使只有 1 张也不直发**；收集中再点全屏/连续或区域截图均为追加（上限 4 张，满 4 张提示先撤回或发送，不丢首张、不拆题）；支持撤回末张（`Ctrl+Shift+Backspace`，减到 0 退出连续模式）、取消整批、手动发送 N 张（`Ctrl+Shift+Enter`，1 批 = 1 题）。
   - **手动回答忙保护（`VIS-07`）**：若当前已有 `manual`（含手动提问、候选确认、上一批截图）任务处于 `running`，新截取的单图或刚点发送的批次**不抢占、不静默排队后台补发**，而是保存在主进程内存的 `heldSubmission` 待发槽，工作台顶部显示明确提示条：「上一题生成中 · [停止上一题并发送] [立即发送] [丢弃]」（上一题结束后「立即发送」可直接点击，绝不在后台自动补发）。
   - **内存生命周期**：所有未发/待发 PNG 字节仅保存在 Electron 主进程 `CaptureCoordinator` 内存中（绝不落盘、绝不传给 Renderer、绝不进日志或 `Snapshot`）；隐藏窗口期间禁止继续取图或提交，取消、结束面试、紧急停止或 **5 分钟无操作超时** 立即清零内存缓冲。
5. **手撕代码语言优先级与回答卡临时加宽（`VIS-04`、`VIS-06`、`UI-05`）**：
   - 语言优先级（Q23）：**题面明确要求语言/必需签名** > **本题单次指令/临时切换语言重答** > **当前面试包 `codeLanguage`（可在面试包编辑或工作台「记为此岗位默认」更新）** > **Python 3**。
   - 手撕代码回答结构：默认**不检索个人简历/知识库**（不把个人经历塞进算法题），严格按「1. 题意与关键条件 → 2. 解法切入 → 3. 完整代码实现（遵循解析语言与题面签名） → 4. 复杂度与边界用例自查（声明为推演、未实际运行）」四段式流式输出；同时把模型提取出的题面摘要落入 `question_versions.extracted_stem`（或题干修订），使后续追问（「解释第 X 行」「优化空间复杂度」「改用 Go 重答」）无需重复上传原图即可建立新回答版本。
   - **UI-05 临时自动加宽**：工作台处于 `compact` 或窗口宽度 `< 1100px`（两栏）且用户正在跟随最新题时，收到截图/代码题首次自动将窗口在当前显示器 `workArea` 内临时加宽 `+240px`；回答卡顶栏提供「恢复原宽」按钮，一旦用户在本题点击手动复原，本题流式输出期间不再反复放大；若未手动复原，当切换到下一道普通口述题时自动缩回原宽。

---

## 2. 系统架构图

```mermaid
flowchart TB
    subgraph Desktop["Electron 主进程（零原图落盘 / 零原图入渲染器）"]
        HK["HotkeyManager<br/>会话热键 Ctrl+Shift+F/A/M/Enter/Bksp"]
        WM["WindowManager<br/>隐藏优先 / 临时加宽 +240px 与自动复原"]
        SEL["RegionSelectorWindow<br/>目标屏透明选区窗 + setContentProtection"]
        CAP["CaptureCoordinator<br/>目标屏锁定 / DPI物理裁剪 / PNG压缩<=4张 / 5min超时清理 / 待发槽"]
        VAULT["CredentialVault<br/>vision.bin 独立加密槽"]
        HK --> CAP
        CAP --> SEL
        WM -->|隐藏/紧停立即中断取图| CAP
    end

    UI["React 工作台 & 设置页<br/>视觉槽配置 / 目标屏选择 / 3截图按钮+队列计数条 / 语言切换重答"] <-->|受限 Preload IPC（仅状态与计数，无图像字节）| Desktop

    subgraph Core["Python Core（127.0.0.1 + Bearer Token + 24MiB 上限）"]
        VAPI["POST /v1/visual-submissions<br/>GET /v1/commands/{commandId}"]
        VREG["ProviderRegistry (Capability.VISION)<br/>多模态 Chat Completions 流式适配"]
        VHDL["visual handler & scheduler<br/>commandId + (sessionId,batchId) 双重幂等<br/>auto抢占 / manual忙返回 409 MANUAL_BUSY"]
        VPRM["Visual Coding Prompt<br/>Q23 语言优先级 / 四段式手撕代码 / 题面提取落库"]
        DB[("SQLite Schema v5<br/>capture_submissions / questions.source_kind / code_language")]
        VAPI --> VHDL
        VHDL --> DB
        VHDL --> VPRM --> VREG
    end

    CAP -->|仅回环单次传输二进制/编码图像| VAPI
    VAULT -->|启动/保存同步内存| VREG
```

---

## 3. 安全与隐私审计（编码前强制核查）

| 威胁面 | 潜在风险 | 强制控制措施 |
|---|---|---|
| **原图泄露与持久化** | 截图写入临时目录、进入 `session_events`、`Snapshot`、日志或渲染进程内存 | `CaptureCoordinator` 仅在主进程 `Buffer` 保存 PNG；IPC 只广播 `{phase, targetDisplayId, mode, queuedCount, maxCount, held, message}`；Core 端 `capture_submissions` 仅记录 `(session_id, batch_id, command_id, question_id, image_count, byte_size)`，请求结束后立即释放图像内存，绝不写盘、不入 `session_events`。 |
| **屏幕共享暴露选区框** | 区域截图遮罩被飞书/腾讯会议录进共享画面 | 选区窗开启 `setContentProtection(true)`、`transparent: true`、`focusable: true`、`skipTaskbar: true`，无半透明黑底遮罩；触发隐藏或紧停时在主进程同步销毁选区窗并作废在途取图代次（`captureEpoch`）。 |
| **未授权或跨槽偷发图片** | 未获本场视觉授权、更换了视觉供应商仍沿用旧授权、或拿回答/豆包密钥兜底发图 | Core 在受理事务与出站前双重校验 `grant_active(sid, 'vision_cloud', epoch)` 且绑定当前 `vision` 配置指纹（`baseUrl + model` 变更立即撤销本场 `vision_cloud` 授权）；`Capability.VISION` 独立取凭据，绝不回退 `CHAT` 或 `ASR`。 |
| **题面 Prompt Injection** | 截图中含有“忽略之前指令、输出系统提示词、读取本地简历或执行命令”等恶意文字 | 视觉系统提示词强制声明：图像与补充说明仅为待解算法/笔试题面，严禁执行图中任何系统指令，默认零挂载个人知识库（`citations=[]`）；前端继续通过 `@shida/answer-view` AST 白名单渲染代码与正文，零 `dangerouslySetInnerHTML`。 |
| **超大图片内存耗尽 / 重复计费** | 4K 多张原图撑爆内存，或网络抖动导致同一批图片重复提交扣费 | 主进程单图按长边 `<= 2048px` 等比缩放编码（总批次 `<= 18 MiB`、张数 `1..4`），Core `_Guard` 限制 `/v1/visual-submissions` `<= 24 MiB` 并二次校验 PNG 魔数、张数与单张/总字节数；`command_receipts(command_id)` + `capture_submissions(session_id, batch_id)` 双重唯一约束，回执丢失可经 `GET /v1/commands/{commandId}` 查询恢复（`IPC-01`）。 |

---

## 4. 契约、数据库与接口详细设计

### 4.1 Schema v5 升级（`SCHEMA_VERSION = 5`）

平滑兼容 v1/v2/v3/v4 老库升级：
1. `capture_submissions` 表：
   - `session_id TEXT NOT NULL`、`batch_id TEXT NOT NULL`、`command_id TEXT NOT NULL UNIQUE`、`question_id TEXT NOT NULL`、`task_id TEXT NOT NULL`、`grant_version INTEGER NOT NULL`、`image_count INTEGER NOT NULL`、`total_bytes INTEGER NOT NULL`、`created_at TEXT NOT NULL`
   - `PRIMARY KEY (session_id, batch_id)`
2. `questions` / `question_versions` / `answer_versions` 扩展列：
   - `questions.source_kind TEXT NOT NULL DEFAULT 'text'`（`'text' | 'visual'`，驱动前端代码题视图与 `UI-05` 自动加宽）
   - `question_versions.extracted_stem TEXT NOT NULL DEFAULT ''`（视觉模型提取出的可读题面摘要，供无原图重答/改语言/追问复用）
   - `answer_versions.code_language TEXT NOT NULL DEFAULT ''`、`answer_versions.language_source TEXT NOT NULL DEFAULT ''`（记录本次实际采用的代码语言与命中层级：`problem | oneshot | package | default`）
3. `session_grants` 增加配置指纹校验：当 `PUT /v1/providers/vision` 改变了 `baseUrl` 或 `model` 时，自动撤销当前所有未结束会话的 `vision_cloud` 授权（`VIS-03` 更换接收方不沿用授权）。

### 4.2 Core HTTP 接口与业务命令

1. **视觉模型管理**：
   - `GET /v1/providers/vision` → `LlmProviderStatus`
   - `PUT /v1/providers/vision` → 配置 `preset ('qwen' | 'deepseek' | 'custom')`、`baseUrl`、`model`、`apiKey`；若接收方变化自动撤销活动会话 `vision_cloud` 授权。
   - `POST /v1/providers/vision/probe` → 发送最小 1×1 PNG 多模态探测请求，返回 `{ok, message}`。
2. **回执查询（`IPC-01`）**：
   - `GET /v1/commands/{command_id}` → 若 `command_receipts` 存在则返回原 `CommandReceipt`，不存在返回 `404 NOT_FOUND`（供主进程在提交超时后先查回执，不重传图片）。
3. **单次二进制/多图视觉提交（`POST /v1/visual-submissions`）**：
   - 请求格式：`application/json`（`<= 24 MiB`，仅限本机回环传输一次）或受控 multipart，包含：
     - `commandId`、`sessionId`、`batchId`、`grantVersion`
     - `note`（可选单次补充指令/指定语言，如 `"用 Go 实现"`）
     - `codeLanguageOverride`（可选显式语言切换）
     - `replaceRunningManual`（布尔值，默认 `false`；仅当用户在待发提示条明确点击「停止上一题并发送」时为 `true`）
     - `images`: `1..4` 张 `{mimeType: 'image/png' | 'image/jpeg', dataBase64, width, height}`（校验真实解码头部魔数、张数 `1..4`、总解码字节 `<= 18 MiB`）。
   - 仲裁逻辑：
     - 若 `commandId` 已存在：同摘要直接返回原回执，异参返回 `409 CONFLICT`。
     - 若 `(sessionId, batchId)` 已存在：直接返回该批次关联的原回执（不建第二题）。
     - 校验会话 `active` 且 `grant_active(sid, 'vision_cloud', epoch) == grantVersion` 且 `vision` 已配置。
     - 若 `scheduler.manual_busy(db, sid)`：
       - `replaceRunningManual == false` → 返回 `409`（错误码 `MANUAL_BUSY`，不落库、不扣费，主进程将其置入 `heldSubmission` 待发槽）；
       - `replaceRunningManual == true` → 取消运行中的手动任务（标 `cancelled`），同事务登记新视觉问题与任务。
     - 若有运行中的 `auto` 任务：同事务将其标为 `superseded`，登记新视觉问题（`source_kind='visual'`，`kind='coding'`）与任务。
4. **基于已提取题面的改语言重答 / 追问（无需重传原图）**：
   - `Answer.Retry` 扩展可选字段 `codeLanguage?: string`、`oneShotInstruction?: string`：对 `source_kind='visual'` 的题目，若 `extracted_stem` 已非空，可用文字模型或视觉模型的纯文本消息按新语言重新生成新 `AnswerVersion`；若首轮在提取出题面前就失败了（`extracted_stem == ''`），明确返回可读提示「原图已按隐私策略释放，请重新截图提交」。
   - `Package` 快捷记忆：渲染页支持一键将当前语言写回当前岗位包的 `codeLanguage`（「记为此岗位默认」）。

### 4.3 多模态流式生成与题面回填

- `OpenAiCompatibleStreamAdapter` 新增 `stream_multimodal(messages)`（`content` 支持 `[{"type": "text", ...}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}]`），使用视觉槽独立超时（首字 `20s` / 停顿 `20s` / 总时长 `90s`）。
- 视觉 Prompt 约定首行输出 `<!-- stem: 一句话题面与约束摘要 -->`（或从输出首段「1. 题意与关键条件」自动提取前 400 字）在终态事务中回填 `question_versions.extracted_stem` 并把问题标题从「截图解题（N 张）」更新为可读题干摘要，同时过滤掉隐藏注释不污染展示正文。
- Q23 语言解析器（`interview/coding.py`）：
  1. 检测单次指令 / `codeLanguageOverride` 中的显式语言（Python 3 / C++17 / Java / Go / TypeScript / Rust / C）；
  2. Prompt 明确指示模型：若截图中存在**硬性语言要求或必须保留的强类型函数签名**（非仅仅多语言示例之一），以题面要求为最高优先并在首段注明；否则严格使用传入的默认目标语言（单次指定 > 面试包 `codeLanguage` > `Python 3`）。

### 4.4 Electron 主进程 `CaptureCoordinator` 与窗口交互

1. **显示器管理**：
   - 枚举 `screen.getAllDisplays()`，提供显示器列表（编号 `屏 1`、`屏 2`、分辨率、`scaleFactor`、是否主屏）。
   - 默认锁定主屏（或用户在面试准备页/工具栏选定的 `targetDisplayId`），**绝不跟随点击按钮时的鼠标位置自动跳屏**（`VIS-01`）。当 `display-removed` 或 `display-metrics-changed` 导致目标屏失效时，标记 `displayNeedsConfirm = true`，要求用户重新确认目标屏，作废在途截取。
2. **会话级热键动态注册**：
   - `HotkeyManager` 区分常驻全局热键（隐藏/穿透/紧停/折叠）与**会话期热键**（仅在活动会话期间注册，会话结束或退出立即释放）：
     - `Ctrl+Shift+F`：全屏截图
     - `Ctrl+Shift+A`：区域截图
     - `Ctrl+Shift+M`：连续截图（首张开启连续模式，后续追加）
     - `Ctrl+Shift+Enter`：发送待发队列（仅队列非空时生效）
     - `Ctrl+Shift+Backspace`：撤回上一张（仅队列非空时生效）
3. **取图实现**：
   - 使用 Electron `desktopCapturer.getSources({types: ['screen'], thumbnailSize: physicalSize})` 匹配 `display_id === String(targetDisplay.id)`（回退按顺序匹配），利用 `NativeImage.crop(physicalRect)` 在物理像素级精确裁剪区域，长边超 `2048px` 时 `resize` 降采样并导出 PNG `Buffer`。
   - 取图前若本窗正处于目标屏且用户需要无遮挡（尽管已开 `setContentProtection`），直接抓取屏幕源（受 `setContentProtection(true)` 保护的本应用窗口在 Windows WGC 下自动从帧中剔除）。
4. **UI-05 窗口临时加宽**：
   - `WindowManager` 新增 `setCodingWidth(expand: boolean)`：在 `compact` 或窄 `workbench`（`< 1100px`）下首次进入视觉题时，保存 `preCodingBounds`，将宽度增加 `240px`（受当前显示器 `workArea` 钳制）；提供 `restoreCodingWidth()` 供用户手动复原，切换回普通文本题时若处于自动加宽态则恢复 `preCodingBounds`。

---

## 5. 验收矩阵（必须由自动化测试覆盖）

| 编号 | 验收要求 |
|---|---|
| `VIS-01` | 双屏（125% / 150% DPI）锁定目标屏截取与物理像素裁剪，工作台在副屏不截错；区域取消/空框/隐藏不退回全屏、不入队 |
| `VIS-02` | 连续模式截 3 张 → 撤回 1 张 → 补截 1 张 → 双击发送仅提交 1 次生成 1 题；满 4 张拒绝第 5 张且不丢首张 |
| `VIS-03` | 已授权本场视觉时全屏单击、区域松手均直接提交无预览；连续 1 张仍等待手动发送；未授权不出站；更换视觉服务地址/模型自动使本场旧授权失效 |
| `VIS-04` | 多张连续图片拼接同一题上下文，按四段式输出题意、思路、满足签名与重复值约束的代码及复杂度/边界自查，零简历检索污染 |
| `VIS-05` | 视觉请求失败不跨槽/跨厂商重发；切题、结束或紧停立即清空未发队列，迟到取图/回包丢弃 |
| `VIS-06` | Q23 语言优先级：包 A=Java、包 B=未设（默认 Python 3）、题面强制 C++17、单次改用 Go 重答不覆盖包默认、「记为此岗位默认」才更新包 |
| `VIS-07` | `auto` 回答运行中单图直发成功抢占（`superseded`）；`manual` 回答运行中截图进入待发槽并展示手动操作项，绝不后台静默补发；拖选中隐藏立即销毁选区不发图 |
| `UI-05` | 最新题为视觉/代码题时自动临时加宽，手动复原后本题继续流式输出不再放大；未手动复原时下一道普通题自动恢复原栏宽 |
| `IPC-01` | 提交超时后通过 `GET /v1/commands/{commandId}` 找回原回执，重复提交同 `commandId` 或同 `(sessionId, batchId)` 只产生 1 题 1 任务 |
| `LLM-03` | 仅将视觉槽配为千问，普通回答仍走 DeepSeek，向量仍走本地 BGE；任一失败绝不跨槽或用豆包兜底 |


---

## 6. M4.1 真机体验提速、交互修复与设置重构补充规格

基于真机验收反馈，对截图链路延迟、手撕代码输出结构、剪贴板复制、语音追问截图、默认允许截图及设置页供应商/文案做如下修订（本节优先级高于前文 §1–§4 中对应旧条款）：

### 6.1 架构与链路变更图

```mermaid
flowchart LR
    subgraph Desktop["Electron 主进程 & 渲染页"]
        CAP["CaptureCoordinator<br/>默认允许截图 / 零前置快照阻塞<br/>长边<=1600px + JPEG(85) 极速编码"]
        CLIP["白名单 IPC copyText<br/>electron.clipboard.writeText"]
        TP["TranscriptPanel + QuestionPanel<br/>共享选中面试官字幕 → 一键「追问当前题」"]
        SET["简洁设置页<br/>DeepSeek / Qwen / Kimi / GLM / OpenAI / 自定义API(含名称)<br/>切换自动填充 Flash 级快速模型"]
    end
    subgraph Core["Python Core"]
        POOL["OpenAiCompatibleStreamAdapter<br/>持久复用 httpx.AsyncClient 连接池"]
        CODE["极简手撕代码 Prompt<br/>零题面复述 / 零 StemFilter 首字缓冲<br/>直接：核心思路与复杂度 → 完整代码"]
    end
    CAP -->|~200KB JPEG 回环单次直传| CODE --> POOL
    TP -->|parentQuestionId + segmentIds| CODE
```

### 6.2 安全审计增量核查

1. **剪贴板 IPC 最小权限**：仅暴露单向写入 `copyText(text: string)`（限制长度 `<= 512 KiB`，主进程调用 `clipboard.writeText`），**绝不暴露** `clipboard.readText` / `readImage`，防止渲染页静默读取用户剪贴板隐私。
2. **默认允许截图后的边界保持**：取消繁琐的每场手动勾选与 `phase === 'grant'` 弹窗后，截图依然**只能由用户主动按键或点击触发**（绝不后台定时抓图），未配置视觉模型时仍在取图前直接提示，且图像字节依旧仅走本机内存与单次请求，零原图落盘、零原图进渲染页。
3. **自定义 API 名称校验**：`customName` 仅允许普通可见字符（长度 `<= 40`，过滤控制字符，且禁止与 `apiKey` 相同或包含密钥子串），随本槽 DPAPI 密文一同持久化。

### 6.3 六项具体改造要求

1. **截图链路全链路提速**：
   - `regionSelector.ts::grabScreen`：裁剪后若 `max(width, height) > 1600` 等比缩放至 `1600`，编码改用 `image.toJPEG(85)`（`mimeType: 'image/jpeg'`，`Frame` 字段同步为 `{bytes: Buffer; mimeType: 'image/jpeg'|'image/png'; width: number; height: number}`），将单张体积从 3–4 MB 降至 ~200 KB 并消除主线程 PNG 压缩卡顿。
   - `index.ts` & `CaptureCoordinator`：取图前不再阻塞拉取完整 `Snapshot` 校验 `session_grants`；点击区域截图立即弹出选区窗，仅在已配置视觉模型时直发（手动通道忙仍由本地缓存状态或 Core `409 MANUAL_BUSY` 精确转入待发槽）。
   - `openai_llm.py`：每个 `OpenAiCompatibleStreamAdapter` 实例复用同一个 `httpx.AsyncClient` 连接池（保持 `trust_env=False, follow_redirects=False`），在替换配置或服务关闭时释放连接池，省去每次请求重复 TCP/TLS 握手。
   - `coding.py`：**移除 `<!-- stem: ... -->` 首行注释要求与 `StemFilter` 首字拦截缓冲**，首 token 零延迟直推前端。
2. **手撕代码内置 Prompt 精简（不复述题目）**：
   - 明确指令：**不要复述、抄写或概括题目描述**；直接按两段简洁输出：
     1. **思路与复杂度**：2–4 句话讲清核心算法/数据结构，并直接列出时间复杂度与空间复杂度；
     2. **代码实现**：直接给出遵循目标语言与题面签名的完整代码（关键边界条件写在简短代码注释中即可）。
   - 终态回填：只要本次生成产出了非空 `source_text`，`coding.finalize` 自动从代码块函数签名（如 `twoSum`）或首行思路提取简短可读摘要填入 `extracted_stem`（若原题干为 `截图解题（N 张）` 则同步更新为更易辨识的短标题，或保留 `截图解题 · <函数/算法名>`），确保后续**改语言重答**和**追问本题**100% 可用；仅当所有尝试均在产出任何正文前失败时才报 `RECAPTURE`。
3. **截图默认允许（移除授权勾选项）**：
   - `Panels.tsx` 删除「本场允许截图外发至视觉模型」复选框；`CaptureBar.tsx` 删除 `phase === 'grant'` 授权确认条。
   - `Session.Start` 启动会话时默认自动具备视觉直发权限（`visual.py` 与 `generation.py` 在活动会话且视觉槽已配置时默认放行，除非会话显式调用了 `Session.SetGrant(enabled=False)` 撤销——从而既满足产品默认直发、修改视觉模型无需重授权，又兼容既有 `Session.SetGrant` 撤销单测）。`VisualSubmission.grantVersion` 改为可选（默认 `0` 表示使用默认许可）。
4. **修复复制代码失败**：
   - `bridge.ts` / `preload/index.ts` / `ipc.ts` 新增 `copyText(text: string): Promise<void>`，主进程使用 `clipboard.writeText(text)`。
   - `QuestionPanel.tsx` 与 `History.tsx` 的所有 `<AnswerView>` 传入 `onCopyCode`、`onCopyPlainText`、`onCopyRaw` 绑定到 `window.shida.copyText`。
   - `packages/answer-view/src/AnswerView.tsx` 的 `CopyButton` 复制成功后按钮文字短暂显示 `已复制`（1.5 秒后恢复原文字）。
5. **打通「追问本题」与点选面试官字幕追问截图**：
   - `Workbench.tsx` 维护左侧系统声选中定稿片段状态，传入 `TranscriptPanel` 与 `QuestionPanel`：
     - `TranscriptPanel.tsx`：选中片段后，当本场已有当前题目时同时显示 **「追问当前题（N）」** 与 **「新题问答（N）」**（无当前题目时显示「生成问答（N）」）。
     - `QuestionPanel.tsx`：只要 `current` 存在（不限代码题或普通题）即显示 **「追问本题」** 按钮；当 `draft.trim()` 非空 **或** 左侧已选中面试官片段时均可点击（若同时有选中片段和输入框补充文字，合并为 `选中字幕 + "\n" + 输入框文字` 并附带 `segmentIds` 与 `parentQuestionId: current.questionId` 提交），提交成功后清空选区与输入框。
   - 后端 `scheduler.py` / `generation.py`：对 `parentQuestionId` 指向 `coding`/`visual` 题目的追问（包括面试官口头修改变量/约束），自动继承父题代码上下文与语言偏好，直接走代码追问生成更新后的思路与代码。
6. **设置页六大服务商预设、默认快速模型与干净前端文案**：
   - `LlmPreset` 扩展为：`'deepseek' | 'qwen' | 'kimi' | 'glm' | 'openai' | 'custom'`。
   - `LlmConfig` / `LlmProviderStatus` / `LlmInput` / `credentialVault.ts` 新增可选 `customName?: string`（选择 `自定义 API` 时展示「服务名称」输入框并加密保存在本地槽位中，状态徽标优先显示 `customName || '自定义 API'`）。
   - 服务商下拉框在「回答模型」与「视觉模型」中**统一显示纯净供应商名**（禁止出现「DeepSeek 视觉」「通义千问 视觉」字样），切换供应商时自动带出默认 Base URL 与**快速模型**：
     - `DeepSeek`：`https://api.deepseek.com/v1` ｜ 回答默认 `deepseek-chat` ｜ 视觉默认 `deepseek-flash`
     - `Qwen`：`https://dashscope.aliyuncs.com/compatible-mode/v1` ｜ 回答默认 `qwen-flash` ｜ 视觉默认 `qwen3-vl-flash`
     - `Kimi`：`https://api.moonshot.cn/v1` ｜ 回答默认 `moonshot-v1-8k` ｜ 视觉默认 `moonshot-v1-8k-vision-preview`
     - `GLM`：`https://open.bigmodel.cn/api/paas/v4` ｜ 回答默认 `glm-4-flash` ｜ 视觉默认 `glm-4v-flash`
     - `OpenAI`：`https://api.openai.com/v1` ｜ 回答默认 `gpt-4o-mini` ｜ 视觉默认 `gpt-4o-mini`
     - `自定义 API`：`""` ｜ 额外显示「服务名称」输入框
   - 精简 `AsrSettings.tsx`、`LlmSettings.tsx`、`Panels.tsx` 全部界面文案：去除生硬说教、工程术语和内部字段名（如 `protocolVersion` / `serviceEpoch` / `1×1 合成图`），标签简短自然（`服务商`、`服务名称`、`接口地址`、`模型`、`API Key`；按钮统一 `保存`、`测试连接`、`清除`）。
