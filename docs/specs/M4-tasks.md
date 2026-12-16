# Milestone 4（D4）模块化任务拆分清单

严格按「共享契约与 Schema v5 → Core 视觉多模态、幂等接收与手撕代码引擎 → Electron 截图状态机、隐身选区窗与自动加宽 → React 设置/准备/工作台联调 → 全仓回归验收」拆分为以下任务，详细设计见 [M4-spec.md](./M4-spec.md)。

## Task 4.1：共享契约升级与 SQLite Schema v5
- **涉及路径**：
  - `contracts/src/index.ts`、`contracts/protocol.json`、`contracts/tests/protocol.test.mjs`
  - `services/core/shida_core/models.py`、`protocol.py`、`storage/db.py`
- **交付要求**：
  - `SCHEMA_VERSION = 5`，平滑迁移 v1/v2/v3/v4 老库（含旧 `command_receipts` 兼容）。
  - 新增 `capture_submissions` 表；扩展 `questions.source_kind ('text' | 'visual')`、`question_versions.extracted_stem`、`answer_versions.code_language` 与 `language_source`。
  - 扩展 `QuestionView`、`Answer`、`RetryPayload`（支持 `codeLanguage` 与 `oneShotInstruction`）、`ErrorCode.MANUAL_BUSY` 及视觉状态/探测类型。

## Task 4.2：Core 视觉槽多模态流、单次图像提交端点、幂等回执查询与 Q23 代码生成
- **涉及路径**：
  - `services/core/shida_core/providers/openai_llm.py`、`providers/registry.py`、`api/management.py`、`api/app.py`
  - `services/core/shida_core/interview/coding.py`（新建：Q23 语言优先级解析、四段式手撕代码 Prompt、题面摘要提取与清理）
  - `services/core/shida_core/interview/visual.py`（新建：`POST /v1/visual-submissions` 图像魔数/张数/体积校验、双重幂等、`auto` 抢占与 `MANUAL_BUSY` 仲裁）
  - `services/core/shida_core/interview/generation.py`、`scheduler.py`、`sessions/handlers/question.py`、`sessions/coordinator.py`
- **交付要求**：
  - 实现 `GET/PUT /v1/providers/vision`（接收方 `baseUrl` 或 `model` 变更时自动撤销活动会话 `vision_cloud` 授权）与 `POST /v1/providers/vision/probe`。
  - 实现 `GET /v1/commands/{command_id}` 回执查询（`IPC-01`）。
  - 实现 `POST /v1/visual-submissions`：校验 `grant_active(sid, 'vision_cloud', epoch) == grantVersion`，默认零检索个人简历，流式完成后回填 `extracted_stem` 与题目摘要，立即释放图像内存（零图像字节落盘或入事件流）。
  - 支持已提取题面的无原图「改语言重答」与追问；若未提取出题面即失败，重试给出明确重截提示。
  - 编写 Python 自动化测试 `services/core/tests/test_m4_visual.py` 覆盖 `VIS-02`~`VIS-07`、`IPC-01`、`LLM-03` 及 v4→v5 迁移。

## Task 4.3：Electron 主进程 `CaptureCoordinator`、DPI 物理裁剪、隐身选区窗、会话热键与 `UI-05` 临时加宽
- **涉及路径**：
  - `apps/desktop/src/bridge.ts`、`apps/desktop/src/preload/index.ts`
  - `apps/desktop/src/main/captureCoordinator.ts`（新建：目标屏锁定与热插拔失效检测、单图直发/连续 `1..4` 张队列、撤回/取消/发送、5 分钟空闲清理、`MANUAL_BUSY` 待发槽、回执超时先查 `GET /v1/commands/{id}`）
  - `apps/desktop/src/main/regionSelector.ts`（新建：目标显示器无边框透明顶置选区窗、`setContentProtection(true)`、无黑底遮罩十字框选、DPI 物理坐标换算、`Esc`/隐藏/紧停立即销毁）
  - `apps/desktop/src/main/hotkeyManager.ts`、`windowManager.ts`、`coreSupervisor.ts`、`ipc.ts`、`index.ts`
- **交付要求**：
  - 会话级热键 `Ctrl+Shift+F` / `Ctrl+Shift+A` / `Ctrl+Shift+M` / `Ctrl+Shift+Enter` / `Ctrl+Shift+Backspace` 随活动会话注册与释放。
  - `WindowManager` 支持视觉/代码题自动临时加宽 `+240px`、手动复原记忆与切回普通题自动缩回（`UI-05`）。
  - 编写 Vitest 单元测试 `apps/desktop/test/capture.test.ts` 覆盖 `VIS-01`、`VIS-02`、`VIS-03`、`VIS-05`、`VIS-07`、`UI-05`、`WIN-06`。

## Task 4.4：React 视觉模型设置、面试包代码语言、准备页授权与工作台截图/代码体验
- **涉及路径**：
  - `apps/desktop/src/renderer/LlmSettings.tsx`（新增独立视觉模型卡片：千问 VL / DeepSeek 视觉 / 自定义预设、`SecretKeyInput` 掩码、连通性测试）
  - `apps/desktop/src/renderer/PackagesPage.tsx`、`Panels.tsx`（岗位包首选代码语言配置；面试准备页目标显示器选择 + 「本场允许截图外发至视觉模型」勾选与接收方明示）
  - `apps/desktop/src/renderer/Workbench.tsx`、`QuestionPanel.tsx`、`workbench.css` / `m3.css`
- **交付要求**：
  - 工具栏提供「目标屏切换」「全屏截图」「区域截图」「连续截图」三个独立入口（移除 M1 占位提示），显示「屏 N · 单图直发」或连续队列条「`2/4` · 撤回 · 发送 2 张 · 取消」，无任何图片预览或缩略图。
  - 未授权点击截图时弹出本场一键开启授权条；手动回答忙时展示「上一题生成中 · 停止并发送 / 立即发送 / 丢弃」待发操作条。
  - 代码题回答卡顶部展示实际采用的语言徽标、快捷「改用其他语言重答」下拉/按钮、「记为此岗位默认」与临时加宽时的「恢复原宽」按钮。
  - 补充渲染层组件集成测试 `apps/desktop/test/m4.test.tsx`。

## Task 4.5：全仓联合验证与安全回归审计
- **验收命令（顺序执行，全部退出码 0）**：
  1. `cd D:\InterviewHelper\services\core; $env:UV_NO_CACHE='1'; uv run pytest -q`
  2. `cd D:\InterviewHelper; npm run typecheck`
  3. `cd D:\InterviewHelper; npm run build`
  4. `cd D:\InterviewHelper; npm test`
- **安全核查**：零原图落盘/入日志/入渲染器、零 `dangerouslySetInnerHTML`、零 SQL 拼接、四槽位凭据严格隔离。


## Task 4.6（M4.1 真机提速与交互/设置打磨）：JPEG 极速截图、连接池复用、零复述代码 Prompt、默认允许截图、原生剪贴板复制、选中字幕追问本题与六大供应商快速预设
- **涉及路径**：
  - `contracts/src/index.ts`、`contracts/protocol.json`、`contracts/tests/protocol.test.mjs`
  - `packages/answer-view/src/AnswerView.tsx`、`packages/answer-view/test/`
  - `services/core/shida_core/models.py`、`protocol.py`、`providers/openai_llm.py`、`providers/registry.py`、`interview/coding.py`、`interview/visual.py`、`interview/generation.py`、`interview/scheduler.py`、`sessions/coordinator.py`、`storage/db.py`
  - `apps/desktop/src/bridge.ts`、`preload/index.ts`、`main/ipc.ts`、`main/index.ts`、`main/captureCoordinator.ts`、`main/regionSelector.ts`、`main/credentialVault.ts`
  - `apps/desktop/src/renderer/LlmSettings.tsx`、`AsrSettings.tsx`、`Panels.tsx`、`CaptureBar.tsx`、`Workbench.tsx`、`TranscriptPanel.tsx`、`QuestionPanel.tsx`、`History.tsx`
  - 测试套件更新与新增（`services/core/tests/test_m4_visual.py`、`apps/desktop/test/capture.test.ts`、`apps/desktop/test/m4.test.tsx`、`apps/desktop/test/m3.test.tsx`、`apps/desktop/test/credentials.test.ts`）
- **交付要求**：
  - 完整落实 [M4-spec.md](./M4-spec.md) §6 的全部 6 项改造，全仓 Python `pytest`、`npm run typecheck`、`npm run build`、`npm test` 顺序执行全部退出码 `0`。
