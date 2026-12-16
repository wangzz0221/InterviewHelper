# Milestone 2（D2）模块化任务拆分（Codex 派发清单）

## Task M2-1：契约扩展 + Python 双轨音频引擎与豆包 Realtime ASR 2.0 适配器
- **范围**：
  1. 扩展 `contracts/`（`protocol.json`, `src/index.ts`, 契约测试）：`SCHEMA_VERSION = 2`，新增音轨/设备/字幕段类型、`Track.Start` / `Track.Stop` / `Track.SetTranscription` / `Transcript.Correct` 命令、`Track.StateChanged` / `Transcript.Finalized` / `Transcript.Corrected` / `Transcript.Partial` / `Track.Level` 事件及 `Snapshot` 扩展字段。
  2. 升级 `services/core/`：
     - `pyproject.toml` 加入 `pyaudiowpatch`（Windows 条件依赖 `sys_platform == 'win32'`）与所需音频/WS 依赖。
     - `storage/db.py`：实现 v1 → v2 平滑迁移脚本（`track_intervals`, `segments`, `segment_revisions`）与崩溃恢复扩展，保留旧库兼容性。
     - `audio/pipeline.py` & `audio/capture.py`：PCM16 16kHz 单声道重采样、RMS 电平计算、有界环形缓冲队列、`PyAudioWPatchSource`（WASAPI Loopback + 麦克风枚举与采集）及 `MockAudioSource`。
     - `providers/doubao_asr.py`：`AsrAdapter` 抽象基类 + `DoubaoRealtimeAsrAdapter`（严格遵循 `session.create` → 等待 `session.created` → `input_audio_buffer.append` → `partial`/`completed` → `session.close` 协议与退避重连）。
     - `audio/manager.py` & `sessions/coordinator.py` & `api/app.py`：双轨独立调度、单路配额优先系统声、本人转写独立开关、优雅收尾、紧停立即断流、`/v1/audio/devices` 与 `/v1/providers/asr` 内存凭据路由。
  3. 编写全面 `pytest` 测试覆盖 `ASR-01` ~ `ASR-06`、v1→v2 迁移与凭据不落盘/不回显。
- **退出条件**：`UV_NO_CACHE=1 uv run pytest -v`（含全部 M1 + M2 测试）与根目录 `npm run typecheck && npm run build && npm test` 全绿。

## Task M2-2：桌面端 DPAPI 凭据安全保管 + 设备预检 + 真实双轨字幕工作台
- **范围**：
  1. 主进程 `apps/desktop/src/main/credentials.ts`：使用 Electron `safeStorage` 加密保管豆包 `X-Api-Key`（不落明文、不进日志、不回显给 Renderer），Core 就绪后自动通过回环鉴权通道同步至 Python 内存。
  2. 扩展 `bridge.ts`、`preload/index.ts`、`main/ipc.ts`、`main/coreSupervisor.ts`、`main/eventStream.ts`：透传设备列表、脱敏 ASR 状态、音轨命令与 `Transcript.Partial` / `Transcript.Finalized` / `Track.Level` / `Track.StateChanged` 事件流。
  3. 升级渲染层：
     - 设置页：新增豆包 Realtime ASR 2.0 凭据设置卡片（保存/清除、仅展示已配置与脱敏尾号）。
     - 面试准备页：加载系统声回环与麦克风设备下拉框、本人转写默认开关、预检展示语音设备与凭据状态，开始面试时按选择启动音轨。
     - 实时工作台：左侧「面试官」与右侧「本人转写」接入真实双轨实时字幕流（临时/定稿替换、电平条、缺口/断线提示、工具栏「本人转写：开/关」独立按钮），左侧保持点击多选最终句段 →「生成问答（N）」合并提交。
  4. 补充 `apps/desktop/test/` Vitest 测试覆盖凭据安全封装、设备预检、双轨字幕流与本人转写开关（`ASR-06`）。
- **退出条件**：全仓 `npm run typecheck && npm run build && npm test` 与 `UV_NO_CACHE=1 uv run pytest -v` 全绿。
