# Milestone 2（D2：真实双轨音频、豆包 Realtime ASR 2.0 与实时字幕流）规格说明书

> **依据**：`拾答-产品需求与系统设计开发文档-v0.1.md` §06–§07（Q13、Q14、Q18、Q24 已确认）与本轮 GrillMe 决策。
> **目标**：在不破坏 M1 全部能力的前提下，交付 Windows 原生双轨音频采集（系统声 WASAPI Loopback + 麦克风）、豆包 Realtime ASR 2.0 流式识别适配、本人转写独立开关、实时字幕与时间线持久化，以及桌面端凭据安全保管与真实双轨工作台联调。

---

## 1. M2 架构图

```mermaid
flowchart TB
    subgraph Desktop["apps/desktop (Electron + React + TS)"]
        Prep["面试准备页: 设备选择 / 本人转写开关 / 预检"]
        Settings["设置页: 豆包 ASR 凭据配置 (仅显示已配置/脱敏)"]
        WB["实时工作台: 左侧系统声字幕(多选生成) + 右侧本人转写(可独立开关)"]
        Main["Electron Main: safeStorage(DPAPI) 加密保管 X-Api-Key"]
        Prep --> Main
        Settings --> Main
        WB <--> Main
    end

    subgraph Core["services/core (Python 3.11 + uv + FastAPI)"]
        API["FastAPI: /v1/audio/devices + /v1/commands + /v1/events"]
        TrackMgr["TrackManager: 双轨独立生命周期 / trackEpoch / 配额降级"]
        CaptureSys["SystemCapture (pyaudiowpatch WASAPI Loopback / Mock)"]
        CaptureMic["MicCapture (pyaudiowpatch Mic / Mock)"]
        DSP["AudioPipeline: 单声道化 -> 16kHz PCM16 -> 电平 -> 有界队列"]
        ASR["DoubaoRealtimeAdapter (抽象基类 + 2.0 JSON WS)"]
        Store["SQLiteWriter (Schema v2): track_intervals / segments / segment_revisions"]
        DB[("SQLite")]
        API <--> TrackMgr
        CaptureSys --> DSP
        CaptureMic --> DSP
        DSP --> ASR
        ASR <--> TrackMgr
        TrackMgr --> Store
        Store --> DB
    end

    Main <-->|127.0.0.1 + Bearer Token (凭据仅内存传递)| API
    ASR <-->|wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime| Doubao["豆包语音 Realtime ASR 2.0"]
```

---

## 2. 简要安全审计（Security-First）

| 风险域 | 潜在威胁 | M2 强制缓解措施 |
|---|---|---|
| **ASR 凭据泄露** | `X-Api-Key` 被写入 SQLite、日志、命令行参数、Renderer 状态或明文配置文件 | Electron 主进程使用 `safeStorage`（Windows DPAPI）加密存储；Renderer 仅见 `configured: boolean` 与脱敏尾号；传给 Python Core 仅走本机 `127.0.0.1` + Bearer Token 请求体并仅驻留内存，严禁落盘与打印日志 |
| **越权/静默开麦** | 用户未授权或关闭「本人转写」时，程序仍打开麦克风或继续向云端上传音频 | 开场关闭本人转写时不申请麦克风设备、不建连；运行中关闭本人转写立即停止采集线程、清空未发帧、作废旧 `trackEpoch` 并释放设备；紧急停止与重启绝不自动恢复采集 |
| **串轨与乱序污染** | 双轨音频混流、网络回包乱序导致对方/本人字幕互换或迟到 partial 覆盖定稿 | `system` 与 `mic` 各自独立采集线程与独立 WebSocket 连接；每条字幕绑定 `(sessionId, source, trackEpoch, itemId)`，按 `startMs` 单调时钟排序；`completed` 终态不可被迟到 `partial` 覆盖 |
| **内存与带宽失控** | 弱网或长会话下 PCM 缓冲无限增长导致 OOM | 每轨使用固定上限的有界环形队列（如最大缓存 3 秒 PCM），队满优先丢弃最旧帧并记录缺口区间，不无限积压 |

---

## 3. 核心协议与数据模型扩展

### 3.1 `contracts/` 契约扩展（`SCHEMA_VERSION = 2`）
- 新增枚举与类型：
  - `TrackSource = 'system' | 'mic'`
  - `TrackStatus = 'idle' | 'starting' | 'running' | 'reconnecting' | 'stopped' | 'error'`
  - `AudioDevice`：`deviceId`, `name`, `kind: 'input' | 'loopback'`, `isDefault`, `sampleRate`, `channels`
  - `TrackState`：`source`, `status`, `trackEpoch`, `deviceId?`, `deviceName?`, `level` (0–1), `gapReason?`, `errorMessage?`
  - `TranscriptSegment`：`segmentId`, `sessionId`, `source`, `trackEpoch`, `itemId`, `revision`, `startMs`, `endMs`, `text`, `isFinal`, `occurredAt`
- 新增命令（统一经 `POST /v1/commands`）：
  - `Track.Start`：启动指定音轨（`source`, `deviceId?`, `mockMode?`）
  - `Track.Stop`：停止指定音轨（`source`, `reason?: 'user' | 'device_lost'`）
  - `Track.SetTranscription`：快捷切换本人转写开关（`source: 'mic'`, `enabled: boolean`, `deviceId?`），不影响 `system` 轨
  - `Transcript.Correct`：修订指定定稿句段（`segmentId`, `expectedRevision`, `text`）
- 新增只读/配置端点（仍需 Bearer Token）：
  - `GET /v1/audio/devices`：枚举本机可用播放回环设备与麦克风设备（无硬件或测试环境返回空列表并附提示，不崩溃）
  - `PUT /v1/providers/asr`：向 Python Core 内存注入豆包 ASR 运行时配置（`apiKey`, `endpoint?`, `model?`）；返回脱敏状态 `{configured, endpoint, model}`，绝不回显明文 `apiKey`
  - `GET /v1/providers/asr`：返回脱敏配置状态
- 新增事件（经 `WS /v1/events`）：
  - **已提交持久事件**（递增 `committedSeq`）：
    - `Track.StateChanged`（含 `source`, `trackEpoch`, `status`, `gapReason?`）
    - `Transcript.Finalized`（含定稿 `TranscriptSegment`）
    - `Transcript.Corrected`（含修订后 `TranscriptSegment`）
  - **瞬态事件**（不消耗 `committedSeq`，可合并覆盖）：
    - `Transcript.Partial`（按 `(source, trackEpoch, itemId)` 覆盖临时句）
    - `Track.Level`（节流推送电平 `0.0–1.0`）
- `Snapshot` 扩展：包含 `tracks: TrackState[]` 与 `segments: TranscriptSegment[]`（按 `startMs` 排序的已定稿句段）。

### 3.2 SQLite Schema v2 迁移（`services/core/shida_core/storage/db.py`）
- 从 `version = 1` 平滑迁移到 `version = 2`（不破坏已有 M1 数据）：
  - `track_intervals(interval_id, session_id, source, track_epoch, device_id, device_name, status, started_at_ms, ended_at_ms, gap_reason)`
  - `segments(segment_id, session_id, source, track_epoch, item_id, start_ms, end_ms, raw_text, current_text, revision, is_final, created_at)`，建立 `UNIQUE(session_id, source, track_epoch, item_id)` 防止重复定稿（`ASR-02`）
  - `segment_revisions(revision_id, segment_id, revision, text, editor, created_at)`
- 启动崩溃恢复（`REC-01`）：额外将遗留未关闭的 `track_intervals` 标为 `interrupted`，绝不自动重开采集。

### 3.3 音频处理与豆包 Realtime ASR 2.0 适配器（`services/core/shida_core/audio/`）
1. **采集抽象与 Windows 原生实现**：
   - 定义 `AudioSource` 抽象接口，提供 `PyAudioWPatchSource`（枚举 WASAPI loopback + 麦克风设备、独立采集线程、单声道化与线性重采样至 `16kHz PCM16`、计算 RMS 电平、写入有界队列）和 `MockAudioSource`（用于自动化测试与无设备联调）。
   - 60ms 聚合分包（1920 字节原始 PCM16 → Base64）按实时节奏发送；**不在客户端裁静音加速上传**，避免破坏服务端断句。
2. **豆包 Realtime ASR 2.0 协议适配器（`providers/doubao_asr.py`）**：
   - 定义 `AsrAdapter` 抽象基类（预留未来兼容历史二进制协议的扩展点），主实现 `DoubaoRealtimeAsrAdapter`：
     - 连接 `wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime`，请求头携带 `X-Api-Key`（绝不写入 URL Query 或日志）。
     - 建连后发送 `session.create`（`type: "transcription"`, `model: "seed-asr-realtime-2.0"`, `audio: {format: "pcm", sample_rate: 16000}`），**严格等待 `session.created` 后才开始发送 `input_audio_buffer.append`**。
     - 消费 `conversation.item.input_audio_transcription.partial` → 发送瞬态 `Transcript.Partial`（替换该 `item_id` 临时文本，不累加拼接）。
     - 忽略 `conversation.item.done` 作为定稿；仅在收到 `conversation.item.input_audio_transcription.completed` 时落库定稿并广播 `Transcript.Finalized`，同一 `(sessionId, source, trackEpoch, itemId)` 最多提交一次；迟到 `partial` 绝不覆盖已定稿句段（`ASR-02`）。
     - 正常停止时发送 `session.close`，在有界超时内（如 2s）等待尾句与 `session.closed`，超时标记“尾句未确认”（`ASR-04`）；紧急停止直接切断连接并丢弃未发帧。
     - 单路短时断网按 `1s / 2s / 4s`（带抖动）退避重连，生成新 `trackEpoch` 并记录缺口区间，另一轨不受影响（`ASR-03`）；凭据失效（401/403）或限流配额错误不无限重试，清晰上报错误类别。
3. **双轨配额降级与本人转写开关（`ASR-05`, `ASR-06`）**：
   - 同时开启双轨时，先建连 `system`，再建连 `mic`。若 `mic` 因配额受限失败，保持 `system` 运行并记录 `mic` 缺口提示“当前仅识别系统声，本人表达复盘将有缺口”；若 `system` 断开，绝不自动把 `mic` 升级为提问触发源。
   - 运行中关闭本人转写：立即停止 `mic` 采集与上行、作废旧 `trackEpoch`、释放设备、迟到回调全部丢弃，保留已有定稿（`ASR-06`）。

### 3.4 桌面端联调（`apps/desktop/`）
1. **凭据安全保管**：主进程 `credentials.ts` 使用 Electron `safeStorage` 加密持久化豆包 `X-Api-Key`（降级检测不可用时明确提示不落明文）；Core 启动就绪后自动同步至 Python 内存。
2. **设置页**：增加「语音识别（豆包 Realtime 2.0）」配置卡片（输入框保存/清除 `X-Api-Key`、仅展示已配置状态与脱敏尾号、模型与端点默认值）。
3. **面试准备页**：加载本机系统声回环设备与麦克风列表；提供「系统声设备选择」「本人转写开关 + 麦克风设备选择」；运行预检时检查设备与 ASR 凭据状态（无凭据不阻断纯文字练习，但明确标出语音不可用警告）。
4. **实时工作台**：
   - 左侧「面试官（系统声）」与右侧「本人转写（麦克风）」接入真实 `Snapshot.segments` 与实时 `Transcript.Partial` / `Transcript.Finalized` 事件流（支持临时句灰色显示 + 定稿高亮、按 `startMs` 排序、缺口/重连状态条与实时电平指示）；
   - 左侧继续保留多选最终片段 → 点击 **`生成问答（N）`** 合并提交为一道问题；
   - 顶部工具栏增加「本人转写：开/关」独立切换按钮（调用 `Track.SetTranscription`，与「收起本人栏」视图折叠明确区分，关闭后工具栏可重新开启）。

---

## 4. M2 验收矩阵映射

| 编号 | 验证方式 | 核心断言 |
|---|---|---|
| `ASR-01` | Python `pytest` | 双轨并发独立识别，轨道标签、时间戳与定稿次序准确，不串路 |
| `ASR-02` | Python `pytest` | 同一 `item_id` 多次 `partial` 覆盖替换、重复 `completed` 幂等只落库一次、迟到 `partial` 不覆盖定稿 |
| `ASR-03` | Python `pytest` | 单路断网按退避重连并递增 `trackEpoch`，另一轨持续工作，停止后不再重连 |
| `ASR-04` | Python `pytest` | 正常结束发送 `session.close` 等待尾句，超时标出尾句未确认而不伪造定稿 |
| `ASR-05` | Python `pytest` | 双路配额受限时优先保留 `system`；`system` 断开时不把 `mic` 自动升级为触发源 |
| `ASR-06` | Python `pytest` + Desktop `Vitest` | 运行中关闭本人转写立即释放 `mic`、作废旧代次、迟到结果丢弃，`system` 正常继续 |
