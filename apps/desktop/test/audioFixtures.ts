/** 真实契约形状的双轨事件，仅构造内存数据，不接触设备。 */
import type {AsrProviderStatus, TrackSource, TrackState, TranscriptSegment} from '@shida/contracts';
import {ASR_DEFAULTS, type AudioEvent, type StreamUpdate} from '../src/bridge';

/** 模拟主进程的脱敏回执，不把保存请求中的密钥带回界面。 */
export function configuredAsr(silenceDurationMs = ASR_DEFAULTS.silenceDurationMs): AsrProviderStatus {
  return {...ASR_DEFAULTS, configured: true, maskedKey: '••••••••1234', silenceDurationMs};
}

export function running(source: TrackSource): TrackState {
  return {source, trackEpoch: 1, status: 'running', level: 0};
}

export function segment(text: string, overrides: Partial<TranscriptSegment> = {}): TranscriptSegment {
  return {
    sessionId: 'live', source: 'system', trackEpoch: 1, segmentId: 'seg', itemId: 'item',
    startMs: 3000, endMs: 4200, text, revision: 1, isFinal: true, occurredAt: '2026-01-01',
    ...overrides,
  };
}

export const header = {
  schemaVersion: 3, sessionId: 'live', serviceEpoch: 'epoch', eventId: 'e', occurredAt: '2026-01-01',
} as const;

export function audio(event: AudioEvent): StreamUpdate {
  return {kind: 'audio', event};
}

export function partial(text: string, source: TrackSource = 'system'): StreamUpdate {
  return audio({...header, type: 'Transcript.Partial',
    payload: segment(text, {source, revision: 0, isFinal: false})});
}
