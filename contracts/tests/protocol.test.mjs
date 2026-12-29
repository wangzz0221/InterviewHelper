/** 比较实际构建产物与 Python 导出的共享协议，阻止枚举静默漂移。 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

import * as contracts from '../dist/index.js';

const protocol = JSON.parse(
    readFileSync(new URL('../protocol.json', import.meta.url), 'utf8'));

test('运行时协议版本和数据版本一致', () => {
  assert.equal(contracts.PROTOCOL_VERSION, protocol.protocolVersion);
  assert.equal(contracts.SCHEMA_VERSION, protocol.schemaVersion);
  assert.equal(protocol.schemaVersion, 6);
});

test('M4 截图提交仅作为独立输入，快照只含文字和语言', () => {
  const defs = protocol.$defs;
  assert.equal(defs.VisualSubmission.properties.images.maxItems, 4);
  assert.equal(defs.VisualSubmission.properties.grantVersion.default, 0);
  assert.ok(!defs.VisualSubmission.required.includes('grantVersion'));
  assert.ok(defs.RetryPayload.properties.codeLanguage);
  assert.ok(defs.RetryPayload.properties.oneShotInstruction);
  assert.ok(defs.Question.properties.sourceKind);
  assert.ok(defs.QuestionVersion.properties.extractedStem);
  assert.ok(defs.Answer.properties.languageSource);
  assert.ok(defs.Answer.properties.codeLanguage);
  assert.ok(!defs.Snapshot.properties.images);
});

test('模型状态仅公开六个预设和可选的短服务名', () => {
  const status = protocol.$defs.LlmProviderStatus;
  assert.deepEqual(status.properties.preset.enum, ['deepseek', 'qwen', 'kimi', 'glm', 'openai', 'custom']);
  assert.equal(status.properties.customName.anyOf[0].maxLength, 40);
  assert.ok(!status.required.includes('customName'));
});

test('M3 四类命令、持久事件及快照字段完整，配置不暴露凭据', () => {
  const defs = protocol.$defs;
  for (const type of ['Session.SetGrant', 'Session.SetMode', 'Question.Confirm', 'Question.Dismiss',
    'Translation.SetEnabled']) {
    assert.ok(defs.CommandEnvelope.discriminator.mapping[type]);
  }
  for (const type of ['Session.ModeChanged', 'Candidate.Updated', 'Translation.StateChanged',
    'Transcript.Translated']) {
    const name = defs.EventEnvelope.discriminator.mapping[type].split('/').pop();
    assert.ok(defs[name].required.includes('committedSeq'));
    assert.equal(defs[name].properties.schemaVersion.const, 6);
  }
  for (const field of ['grants', 'translation', 'translations', 'candidates', 'triggerMode']) {
    assert.ok(defs.Snapshot.required.includes(field));
  }
  assert.equal('committedSeq' in defs.DeltaEvent.properties, false);
  assert.ok(defs.DeltaPayload.required.includes('fromSeq'));
  assert.ok(defs.LegacyDeltaEvent.required.includes('committedSeq'));
  assert.equal('outboundStage' in defs.TaskInfo.properties, false);
  assert.equal(defs.AsrProviderStatus.properties.silenceDurationMs.default, 800);
  for (const name of ['SessionConfig', 'SessionInfo', 'Snapshot']) {
    assert.equal(defs[name].properties.useAllDocuments.default, false);
  }
  assert.ok(defs.ModelDownloadStatus.required.includes('downloadedBytes'));
  assert.ok(defs.Answer.required.includes('citations'));
  assert.deepEqual(defs.SessionInfo.properties.triggerMode.enum, ['auto', 'semi', 'manual']);
  for (const name of ['EmbeddingProviderStatus', 'LlmProviderStatus']) {
    assert.equal('apiKey' in defs[name].properties, false);
  }
  for (const name of ['InterviewPackage', 'DocumentChunk', 'DocumentSummary', 'PromptLayers',
    'MatrixRow', 'ProjectCard', 'HotwordRule', 'PredictedQa', 'SelfIntroDrafts']) {
    assert.equal(defs[name].additionalProperties, false);
  }
});

test('音轨与字幕命令、快照及瞬态事件的游标约束', () => {
  const defs = protocol.$defs;
  const commands = defs.CommandEnvelope.discriminator.mapping;
  for (const type of ['Track.Start', 'Track.Stop', 'Track.SetTranscription', 'Transcript.Correct']) {
    assert.ok(commands[type]);
  }
  assert.equal(defs.TranscriptionPayload.properties.source.const, 'mic');
  assert.deepEqual(defs.TrackState.properties.source.enum, ['system', 'mic']);
  assert.deepEqual(defs.TrackState.properties.status.enum,
      ['idle', 'starting', 'running', 'reconnecting', 'stopped', 'error']);
  for (const field of ['tracks', 'segments']) assert.ok(defs.Snapshot.required.includes(field));
  for (const type of ['Track.StateChanged', 'Transcript.Finalized', 'Transcript.Corrected',
    'Track.Level', 'Transcript.Partial']) {
    const name = defs.EventEnvelope.discriminator.mapping[type].split('/').pop();
    const committed = !['Track.Level', 'Transcript.Partial'].includes(type);
    assert.equal(defs[name].required.includes('committedSeq'), committed);
    assert.equal('committedSeq' in defs[name].properties, committed);
    assert.equal(defs[name].additionalProperties, false);
  }
});

for (const name of ['ErrorCode', 'TerminalStatus', 'ContentFormat']) {
  test(name + ' 与共享 JSON 枚举逐项一致', () => {
    assert.deepEqual(Object.values(contracts[name]), protocol.$defs[name].enum);
  });
}
