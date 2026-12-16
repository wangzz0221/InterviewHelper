# Milestone 3（D3）模块化任务拆分清单

严格按「契约先行 → Core 数据与双模式 RAG → Core LLM 流式问答、判题与翻译 → Desktop 完整页面与工作台联调 → 全仓联合验收」拆分为以下可独立测试的模块任务，交由 Codex 落地编码与自动化测试：

## Task 3.1：共享契约升级与 SQLite Schema v3 + 知识库双模式 RAG + 岗位面试包内核
- **涉及路径**：
  - `contracts/src/index.ts`、`contracts/protocol.json`、`contracts/test/`
  - `services/core/pyproject.toml`（新增轻量纯 Python / 跨平台轮子：`pypdf`、`python-docx`、`onnxruntime`、`tokenizers`；保持 `httpx` 作为正式运行时依赖以支持异步 SSE 流与云端 Embedding）
  - `services/core/shida_core/models.py`、`protocol.py`、`storage/db.py`
  - `services/core/shida_core/rag/`（`parsers.py`、`chunker.py`、`fts.py`、`embeddings.py`、`retriever.py`）
  - `services/core/shida_core/packages/`（`manager.py`：岗位包 CRUD、版本冻结、JD 拆解与匹配矩阵、热词本地术语纠错）
- **交付要求**：
  - `SCHEMA_VERSION = 3`，支持全新建库与 v1/v2 老数据库平滑升级（旧 `command_receipts` 快照兼容重放）。
  - 文档解析支持 `.md` / `.txt` / `.docx` / `.pdf` 及直接粘贴文本；扫描/少字 PDF 页标记 `needs_review` 与 `parseWarning`，不崩溃、不静默上云。
  - SQLite FTS5 中英双语分词/二元字词索引 + `LocalOnnxBgeEmbedding`（无模型文件时真实返回 `fts_only`，严禁 hash 伪向量冒充）+ `CloudOpenAiEmbedding`（两步授权与 `cloudConsent` 强校验、可取消后台重建、模型指纹代次隔离）。
  - 五分项融合重排、跨包权限隔离、指标数值/单位冲突检测、资料撤销实时拦截。
  - 覆盖单元测试：`RAG-01` ~ `RAG-07`、`DATA-01` 及 v1/v2 → v3 迁移回归测试。

## Task 3.2：OpenAI 兼容流式 LLM 适配器、四级提示词、三种模式自动判题与可选实时翻译
- **涉及路径**：
  - `services/core/shida_core/providers/openai_llm.py`（DeepSeek / 通义千问 / 自定义 OpenAI 兼容 SSE 流式客户端，增量 UTF-8 解码，首字/停顿/总时长超时，`length` 截断与空正文识别）
  - `services/core/shida_core/prompts/layers.py`（全局 / 场景 / 岗位 / 单次四级提示词冲突合并与快照记录，Q16 无证据防编造系统护栏，`<evidence>` 防注入封装）
  - `services/core/shida_core/interview/detector.py`（`auto` / `semi` / `manual` 三模式状态机、40 句窗口过滤寒暄/未完句、300ms 可取消合并窗口、追问指代关联 `parentQuestionId`、热词本地替换）
  - `services/core/shida_core/interview/scheduler.py`、`translation.py`、`sessions/coordinator.py`、`api/app.py`
- **交付要求**：
  - 完整保留 `AskPayload.mock` 测试流兼容（既有 M1/M2 测试零破坏）；当 `mock` 未传时走真实 RAG 检索 + LLM 流式生成（未配置 LLM 时返回明确错误提示，绝不调用豆包 ASR 凭据，失败绝不自动跨厂商转发）。
  - 严格实现 §8.4 任务仲裁：手动提问抢占自动生成（自动任务标 `superseded` 且迟到帧丢弃）；自动候选绝不打断运行中的手动生成（转为待确认候选）。
  - 完整实现 `Session.SetMode`、`Question.Confirm`、`Question.Dismiss`、`Translation.SetEnabled` 命令及全部 `/v1/library/*`、`/v1/packages/*`、`/v1/providers/*`、`/v1/prompts/*` 端点。
  - 覆盖单元测试：`QUE-01` ~ `QUE-03`、`LLM-01` ~ `LLM-05`、`TRN-01`。

## Task 3.3：桌面端三槽位加密凭据、知识库页、面试包页、设置与实时工作台联调
- **涉及路径**：
  - `apps/desktop/src/bridge.ts`、`apps/desktop/src/preload/index.ts`
  - `apps/desktop/src/main/credentials.ts`（扩展支持 `asr` / `llm` / `embedding` 三个独立 DPAPI 加密槽位，端点变更强制重输密钥，启动自动同步 Core 内存）
  - `apps/desktop/src/main/coreSupervisor.ts`、`apps/desktop/src/main/ipc.ts`（新增受控文件选择导入 `library:pickAndImport` 及知识库/面试包/模型/提示词 IPC 白名单通道）
  - `apps/desktop/src/renderer/`：
    - `LibraryPage.tsx`（文档文件/粘贴导入、解析状态与分块预览、检索模式徽标、试搜验证、云端建库授权开关、撤销/删除）
    - `PackagesPage.tsx`（岗位包管理、JD 拆解与匹配矩阵、项目卡、30/60/90s 自我介绍、知识库勾选绑定、预测题库、热词与专属提示词）
    - `LlmSettings.tsx`（DeepSeek/千问预设与密钥配置、连通性探测、本地 ONNX 模型目录检测/设置、云端向量两步授权确认重建、四级提示词编辑器）
    - `Panels.tsx` / `AudioSetup.tsx`（面试准备页支持选择岗位面试包、默认触发模式、生效资料范围预览与 LLM/ASR/RAG 综合预检）
    - `Workbench.tsx` / `QuestionPanel.tsx` / `TranscriptPanel.tsx` / `stream.ts`（工具栏三模式实时切换 + 完整模式实时翻译开关、半自动待确认候选条、单次补充指令输入、回答卡引用依据折叠面板、系统声字幕译文展示）
- **交付要求**：
  - 遵循 AR 深浅半透明视觉体系，所有代码与注释符合 Google TypeScript Style Guide + 简体中文详细注释。
  - 新增桌面端 Vitest 自动化测试（三槽位加密隔离、知识库与面试包交互、工作台候选确认/引用依据展示/实时翻译投影）。

## Task 3.4：全仓联合验证与安全回归审计
- **验收标准**：
  - `npm run typecheck`、`npm run build`、`npm test` 全部 0 错误通过；
  - `cd services/core; $env:UV_NO_CACHE='1'; uv run pytest -v` 全部 0 错误通过；
  - 核查无凭据落盘/入日志、无 `dangerouslySetInnerHTML`、无未过滤 SQL 拼接、无遗留临时文件。

## Task 3.5（M3.1 后端与契约加固）：800ms 默认断句、话轮感知判题、双轨背景注入、自由练习检索、末4位掩码、豆包探测与本地 BGE 下载器
- **涉及路径**：
  - `contracts/src/index.ts`、`contracts/protocol.json`、`services/core/shida_core/models.py`、`protocol.py`
  - `services/core/shida_core/providers/doubao_asr.py`、`openai_llm.py`
  - `services/core/shida_core/rag/downloader.py`、`embeddings.py`、`index.py`、`library.py`
  - `services/core/shida_core/interview/detector.py`、`generation.py`、`prompts/layers.py`
  - `services/core/shida_core/sessions/coordinator.py`、`storage/db.py`、`api/app.py`、`api/management.py`
- **交付要求**：
  - 默认 `silenceDurationMs` 升级为 `800`，新增 `POST /v1/providers/asr/probe` 真实握手探测。
  - 三槽位 `maskedKey` 统一为 `••••••••` + 末尾 4 位（长度 `<=4` 时仅 `••••••••`），拒绝掩码串误存。
  - 实现 `bge-small-zh-v1.5` 官方 ONNX + tokenizer 流式下载器（主备镜像回退、SHA-256 校验、进度查询与取消、热激活）及云端批量向量化（每批最多 16 块）。
  - 升级话轮感知 `QuestionDetector`（感知 `Partial` 防半句抢跑、吸附 `<=2.5s` 前置铺垫句、扩充中英口语面试规则、长陈述句自动转 `pending` 候选、切模式保留背景窗口）。
  - 回答生成注入最近 12 句双轨已确认对话 `<conversation>`；支持自由练习 `useAllDocuments` 检索开关；消除 `db.snapshot()` N+1 查询。

## Task 3.6（M3.1 桌面端加固）：三处黑点+末4位密钥框、豆包连通测试、本地模型一键下载/跳转、增量事件投影与交互加固
- **涉及路径**：
  - `apps/desktop/src/bridge.ts`、`preload/index.ts`、`main/credentials.ts`、`main/modelCredentials.ts`、`main/management.ts`、`main/ipc.ts`、`main/eventStream.ts`
  - `apps/desktop/src/renderer/SecretKeyInput.tsx`、`AsrSettings.tsx`、`LlmSettings.tsx`、`LibraryPage.tsx`、`PackagesPage.tsx`、`Panels.tsx`、`Workbench.tsx`、`QuestionPanel.tsx`、`History.tsx`、`stream.ts`、`m3.css`
- **交付要求**：
  - 豆包 ASR、回答生成、云端向量三处 API Key 框已配置时直观展示 `••••••••XXXX`（编辑时不污染原密钥），豆包设置卡增加「测试连通性」按钮。
  - 向量设置卡与知识库提供「一键下载本地 BGE 模型」（实时进度条 + 取消 + 完成后可一键建库）及「查看 BGE 官方模型页 ↗」（主进程白名单 `shell.openExternal`）。
  - 面试准备页在自由练习且知识库非空时提供「自由练习允许检索当前知识库资料」勾选开关；知识库导入支持快捷绑定岗位包。
  - `eventStream.ts` + `stream.ts` 对模式/翻译/译文/候选事件直接增量投影；穿透模式下工具栏控件不因跨出 52px 失效，`1280px` 保留核心操作短文字；`PackagesPage` 移除 `window.confirm`；`History.tsx` 支持回看本场双轨字幕与译文。

