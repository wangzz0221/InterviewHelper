# M5 — 面试包重构与工作区体验优化规格书

本规格书定义拾答 Shida v1.3（M5）的面试包重构、全局自我介绍隐身阅读浮层、工作区精简与自定义快捷键改造方案。全部改动严格遵守 [AGENTS.md](../../AGENTS.md) 工程约束与安全红线。

## 1. 目标与总体架构

- **一岗一包、极简输入**：支持上传、拖拽、`Ctrl+V` 粘贴 JD 截图（≤ 4 张）及整段文本，一键由模型提取公司、岗位、级别、精简岗位画像、完整 JD、默认代码语言与推荐专业术语，用户勾选采纳。
- **术语正向录入、三层协同**：废除强制“错识别词”，改为仅录入正确术语（支持批量粘贴、内置领域词包、拼写建议）；旧版 `hotwords` 退居高级可选折叠区，兼容历史包。
- **全局自我介绍、主窗内隐身浮层**：将自我介绍抽离为全局通用内容（不限字数与时长），在正式面试窗口顶栏一键展开**主窗内高层 DOM 隐身浮层**阅读，讲完手动关闭。
- **工作区精简与快捷键可配置**：删除无用“场景”下拉框、首页直接以「面试包」列替代并移除行内 `MD`/`JSON`；将「回答偏好」移入「面试准备」，删除设置页「窗口外观」；4 个全局热键 + 5 个截图快捷键支持录制修改、持久化与失败自动回滚。

```mermaid
flowchart TB
    subgraph Prep["面试准备 & 全局配置"]
        P1["回答偏好 (全局)"]
        P2["全局自我介绍 (不限字数/时长)"]
        P3["音轨 / 面试包 / 截图目标屏 / 预检"]
    end

    subgraph Pkg["面试包 (一岗一包, 版本冻结)"]
        K1["快速图/文导入 (≤4图内存驻留)"]
        K2["基础信息 + jdSummary + rawJd"]
        K3["领域术语表 Glossary + 可选旧 hotwords"]
        K4["关联资料 + 偏好 + 可选项目卡/专属自我介绍覆盖"]
        K5["考点拆解 & 模拟练 (高频词一键回填术语)"]
        K1 --> K2 & K3
        K5 -.回填.-> K3
    end

    subgraph Runtime["正式面试运行时"]
        W1["顶栏「自我介绍」按钮 → 主窗内隐身阅读浮层"]
        R1["L1 · 豆包 ASR 2.0 session.create 热词增强 (自动降级)"]
        R2["L2 · LLM & 翻译注入 <glossary>"]
        R3["L3 · 稳定前缀 Prompt Cache (<role_profile>+<glossary>+<project>)"]
    end

    P2 --> W1
    K4 -.专属覆盖优先.-> W1
    K3 --> R1 & R2
    K2 & K3 & K4 --> R3
```

## 2. 安全与隐私红线审计

| 风险点 | 防护措施 |
|---|---|
| **自我介绍弹窗泄露/穿帮** | 必须为**主窗口内部 DOM 浮层**，严禁另开 `BrowserWindow`；天然继承 `setContentProtection(true)`、`skipTaskbar: true`、`Ctrl+Shift+H` 隐藏与 `Ctrl+Alt+X` 紧停（0 ms 同步消失）。 |
| **自定义热键导致紧停失效** | 仅允许白名单动作名与合法 Electron Accelerator，强制至少含 1 个修饰键、禁止应用内重复；重新注册失败时**原子回滚恢复原键位**，托盘与界面提示同步更新。 |
| **JD 截图隐私与内存滥用** | 单次 ≤ 4 张、最大边 1600 px JPEG、总字节 ≤ 12 MiB；图片**绝不落盘、不进 SQLite 或日志**，仅内存驻留并在请求结束 `finally` 立即清空。 |
| **未授权外发与静默扣费** | AI 提取、岗位拆解、均须用户显式点击，按钮旁注明目标服务商域名与模型；含图但未配置视觉模型时直接拦截提示，不静默丢图或跨槽借用密钥。 |
| **Prompt Injection 与履历越界** | `<role_profile>`、`<glossary>`、`<jd>` 均经 `html.escape` 置于 `user` 静态数据区块；`_GUARD` 硬声明 `<glossary>` 仅用于语音容错与术语拼写，**严禁作为本人项目履历证据**；单个术语 ≤ 64 字符、总数 ≤ 120 条，禁换行与控制字符。 |
| **协议与历史数据兼容** | **保持 `SCHEMA_VERSION = 6` 不变**；新增表采用幂等 `CREATE TABLE IF NOT EXISTS`，`InterviewPackage` 新增字段全部可选带默认值；`scenario` 底层默认传 `"general"`；旧包 `hotwords` 与 `selfIntro` 自动无损保留。 |

## 3. 分批实施契约与界面布局

### Batch 1：工作区精简 + 自定义快捷键 + 全局自我介绍与隐身浮层

1. **首页 [History.tsx](../../apps/desktop/src/renderer/History.tsx)**
   - 原「面试场景」列替换为 **「面试包」** 列（显示 `row.packageName || '自由练习'`），搜索同步匹配面试包名；
   - 删除每行操作列的 `MD` / `JSON` 快捷按钮（保留「查看详情」「删除」、列表勾选批量导出、详情页复制与导出）。
2. **「面试准备」与「设置」重组**
   - 删除「面试准备」右上角单选项“场景”下拉框（发往 Core 的命令默认传 `scenario: 'general'`）；
   - 删除「设置」页中的「窗口外观」卡片（保留顶部标题栏/工作台工具条常驻的 `<AppearanceControls/>`）；
   - 将 `<Preferences/>`（回答偏好）从 `LlmSettings.tsx` 移入「面试准备」页。
3. **全局自我介绍（不限字数/时长）与主窗内隐身浮层**
   - **后端**：`SQLiteWriter` 启动幂等建表 `user_profile(id INTEGER PRIMARY KEY CHECK(id=1), self_intro TEXT NOT NULL DEFAULT '')`；新增：
     - `GET /v1/profile/self-intro` → `{"selfIntro": "..."}`
     - `PUT /v1/profile/self-intro`（体 `{"selfIntro": "..."}`，不限字数与时长，受既有限流保护）
     - `GET /v1/sessions/{session_id}/intro` → `{"text": "...", "source": "package"|"global"|"none"}`（按 `本场冻结包专属覆盖 > 全局自我介绍` 返回，0 外部调用）
     - `layers.introduction(text, package, global_intro="")` 与 `AnswerEngine._generate` 共用上述优先级，兼容旧包 `sec30/sec60/sec90`。
   - **前端**：「面试准备」页新增「全局自我介绍」卡片（宽敞文本框、无字数/时长限制、底部显示字数与约略口述分钟数、保存与还原）；工作台 `Toolbar` 新增「自我介绍」按钮，点击在主窗内弹出隐身阅读浮层（复用 `@shida/answer-view` `<AnswerView/>` 安全渲染，`A- / A+` 字号调节、返回顶部、平滑滚动、点击关闭或 `Esc` 手动关闭；期间后台双轨转写与判题持续不中断）。
4. **自定义快捷键**
   - 支持自定义 4 个全局热键（`visibility`、`passThrough`、`emergency`、`collapse`）+ 5 个截图快捷键（`full`、`region`、`multi`、`send`、`undo`）；
   - 持久化于 `userData/hotkeys.json`（严格白名单校验、必须含修饰键、禁止重复）；
   - 主进程提供 `saveHotkeys` / `resetHotkeys` IPC（失败原子回滚原键位并返回原因），更新托盘菜单文案并广播给渲染进程；设置页支持点击录制、保存、单条/全部恢复默认，工具条与截图按钮 `data-tip` 动态展示当前生效键位。

### Batch 2：领域专业术语表（Glossary）+ 三层联动 + Prompt 缓存前缀优化

1. **数据模型与兼容**
   - `InterviewPackage`（`contracts/`、`models.py`）新增可选字段：
     - `glossary: list[GlossaryTerm]`（`{term: str, note: str = ""}`，单条 `term` 1~64 字符、去控制字符与换行，总数 ≤ 120）；
     - `jd_summary / jdSummary: str = ""`（300~500 字精简岗位画像）。
   - 取消旧 `hotwords` 必填校验，旧规则保留为折叠高级固定替换。
2. **三层全链路联动**
   - **L1（ASR 源头热词增强）**：音轨启动时从本场冻结包 `glossary` 读取并优先挑选英文/缩写专词（受预算控制），在 `DoubaoRealtimeAsrAdapter.open()` 的 `session.create` 中注入热词字段；若服务端返回协议/参数拒绝，当次连接自动降级为无热词重连一次并记录轻量降级状态提示，绝不阻塞录音。
   - **L2（LLM & 翻译 `<glossary>`）**：回答请求注入静态 `<glossary>`（经 `html.escape` 转义），`_GUARD` 说明谐音/拼写容错规则并严禁将其当作履历证据；实时翻译开启时附加轻量术语表保持专词原文。
   - **L3（稳定前缀命中 Prefix Prompt Cache）**：`layers.messages` 优先使用 `jdSummary` 作为 `<role_profile>`（为空回退截断版 `rawJd`），并将本场不变前缀 `<role_profile>` + `<glossary>` + `<project>` 置于 `user` 内容前段，动态 `<evidence>` + `<conversation>` + `<parent>` + `<question>` 置于后段。
3. **内置领域词包与拼写建议纯模块**（`glossaryPresets.ts`）
   - 内置 `RL / 后训练`、`Agent / RAG`、`大模型推理与训练 Infra`、`后端与高并发` 词包一键导入；
   - 支持逗号/顿号/分号/换行批量粘贴生成可删除胶囊、忽略大小写去重、常见拼写偏差非阻塞建议（如 `tracjactory → trajectory`）。

### Batch 3：多模态智能建包（JD 截图 / 粘贴文本一键 AI 提取）

1. **后端受控提取接口**
   - 新增 `services/core/shida_core/packages/extractor.py` 并挂载 `POST /v1/packages/extract`；
   - 纯文本走 `Capability.CHAT`，含图/图文走 `Capability.VISION`（≤ 4 张、总请求体受 `_Guard` 12 MiB 限制）；未配置对应模型返回明确提示；
   - 返回结构化草稿 JSON：`company`、`role`、`level`、`suggestedName`、`jdSummary`、`cleanJd`、`codeLanguage`、`suggestedTerms`；
   - 图片仅内存驻留，`finally` 立即清空，不落盘、不入库、不入日志。
2. **桌面端输入与预览采纳**
   - 支持文件选择上传、拖拽图片与建包区 `Ctrl+V` 粘贴图片（统一缩放至最大边 1600 px JPEG）；
   - 显式点击「AI 一键提取」（旁注外发目标域名与模型），完成后展示差异预览卡片供逐项勾选采纳（支持新建填包与已有包增量追加，绝不静默覆盖手写内容）。

### Batch 4：面试包三页签重构与闭环收尾

- **顶部就绪概览条**：实时汇总 `关联资料 N 份` · `领域术语 M 个` · `全局自我介绍（已填/未填）` · `考点状态`。
- **① 岗位与术语**：图/文快速导入台 → 紧凑 2 行基础信息（包名、公司、岗位、级别、默认代码语言）→ 领域术语胶囊区（批量粘贴、一键套用词包、拼写建议、折叠高级固定替换）→ 折叠完整原始 JD。
- **② 资料与偏好**：按类型分组的资料选择器（支持搜索、一键勾选个人履历、显示索引就绪状态）→ 本岗触发模式与岗位提示词 → 折叠补充项目卡 & 折叠可选“本岗专属自我介绍覆盖”（默认继承全局稿）。
- **③ 考点拆解与模拟练**：合并原“岗位分析”与“模拟练习”，考点卡片直接关联对应追问与模拟题，并增加「将新发现的高频技术词一键加入术语表」入口。

## 4. 验收用例清单

| 编号 | 场景 | 通过标准 |
|---|---|---|
| M5-01 | 首页面试记录表 | 原「面试场景」列改为「面试包」列（无包显示 `自由练习`），行内无 `MD`/`JSON`，批量导出与详情导出正常 |
| M5-02 | 面试准备与设置页整理 | 「面试准备」无“场景”下拉框且含「回答偏好」与「全局自我介绍」；「设置」无「窗口外观」，顶栏外观控制正常 |
| M5-03 | 全局自我介绍与优先级 | 不限字数保存并跨重启保留；`GET /v1/sessions/{id}/intro` 遵循 `冻结包覆盖 > 全局 > none`；本地直出一致 |
| M5-04 | 工作台自我介绍隐身浮层 | 顶栏按钮可开关，`Esc`/关闭按钮手动关闭，`A-/A+` 字号与滚动正常，未新开 `BrowserWindow`，转写不中断 |
| M5-05 | 自定义快捷键与回滚 | 修改 4 个全局热键 + 5 个截图快捷键可持久化生效；拒绝无修饰键/重复绑定；注册失败自动回滚并保留紧停；tooltip 同步 |
| M5-06 | 领域术语表与旧包兼容 | 仅填正确术语可保存；内置词包与批量粘贴去重正常；旧包 `hotwords` 保留在高级区继续生效 |
| M5-07 | L1 ASR 热词注入与降级 | `session.create` 正确携带受限热词；服务端拒绝热词字段时自动无热词降级重连，录音不中断 |
| M5-08 | L2/L3 `<glossary>` 与前缀顺序 | `<glossary>` 经 HTML 转义且含禁止当履历证据守卫；翻译携带术语；稳定前缀位于动态 `<evidence>` 之前 |
| M5-09 | 多模态智能建包 | `POST /v1/packages/extract` 支持纯文与 ≤4 图提取；未配置视觉模型拦截；图片 `finally` 清空不落盘 |
| M5-10 | 提取预览勾选采纳 | 勾选后仅更新选中字段与术语，取消或增量追加不覆盖既有手写内容 |
| M5-11 | 面试包三页签与回填闭环 | 就绪概览准确；考点拆解新术语可一键加入术语表 |
| M5-12 | 全仓回归 | `uv run pytest`、`npm run build`、`npm run typecheck`、`npm test` 全部通过（退出码 0） |
