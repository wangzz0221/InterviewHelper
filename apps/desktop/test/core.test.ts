/** 真实回环服务使用独立临时数据目录，不读取用户的桌面记录。 */
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {expect, it, vi} from 'vitest';
import {WebSocketServer} from 'ws';
import {watchSession} from '../src/main/eventStream';
import {CoreSupervisor, launchOptions, parseReady} from '../src/main/coreSupervisor';
import type {StreamUpdate} from '../src/bridge';
import {project} from '../src/renderer/stream';

const ready = {
  event: 'ready', host: '127.0.0.1', port: 54321,
  protocolVersion: '1.0', schemaVersion: 5, serviceEpoch: 'first',
};

it('只信任回环动态端口及匹配的版本', () => {
  expect(parseReady(JSON.stringify(ready))).toEqual(ready);
  for (const change of [{host: '0.0.0.0'}, {port: 0}, {port: 65536}, {serviceEpoch: ''},
    {schemaVersion: 1}, {protocolVersion: '0.9'}, {event: 'starting'}]) {
    expect(() => parseReady(JSON.stringify({...ready, ...change}))).toThrow();
  }
  expect(() => parseReady('not json')).toThrow();
});

it('随机 32 字节凭据只在子进程环境，默认走 uv，可指定解释器', () => {
  const uv = launchOptions('core dir', 'data', {});
  expect(uv.file).toBe('uv');
  expect(uv.args).toEqual(['run', '--project', 'core dir', 'python',
    '-m', 'shida_core', '--port', '0', '--data-dir', 'data']);
  expect(uv.env.UV_NO_CACHE).toBe('1');
  expect(uv.env.SHIDA_CORE_TOKEN).toMatch(/^[0-9a-f]{64}$/);
  expect(uv.args.join(' ')).not.toContain(uv.env.SHIDA_CORE_TOKEN);
  const direct = launchOptions('core', 'data', {SHIDA_CORE_PYTHON: 'local/python'});
  expect(direct.env.SHIDA_CORE_TOKEN).not.toBe(uv.env.SHIDA_CORE_TOKEN);
  expect(direct.file).toBe('local/python');
  expect(direct.args[0]).toBe('-m');
});

it('真实 Core：鉴权、快照、流式增量、断代重取、停机清理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shida-desktop-'));
  vi.stubEnv('APPDATA', dir);
  vi.stubEnv('LOCALAPPDATA', dir);
  const core = new CoreSupervisor(() => {});
  try {
    await core.start(resolve('../../services/core'), dir);
    const epoch = core.runtime()?.serviceEpoch;
    expect(epoch).toBeTruthy();
    const receipt = await core.command<'Session.Start'>({
      commandId: 'start', type: 'Session.Start', payload: {scenario: 'general'},
    });
    const id = receipt.sessionId;
    expect((await core.sessions())[0].sessionId).toBe(id);
    let session = receipt.result;
    const updates: StreamUpdate[] = [];
    core.subscribe(id, update => {
      updates.push(update);
      session = project(session, update);
    });
    await vi.waitFor(() => expect(updates).toContainEqual({kind: 'connection', connected: true}));
    await core.command({type: 'Question.Ask', sessionId: id, commandId: 'ask',
      payload: {text: '流式测试', mock: {delayMs: 200, chunks: ['**测试**', '完成']}}});
    await vi.waitFor(() => expect(session.questions[0]?.versions[0].answers[0].status)
        .toBe('completed'), {timeout: 5000});
    expect(updates.some(update => update.kind === 'delta')).toBe(true);
    expect(session.questions[0].versions[0].answers[0].sourceText).toBe('**测试**完成');
    await core.command({type: 'Session.EmergencyStop', sessionId: id, commandId: 'stop', payload: {}});
    await vi.waitFor(() => expect(session.status).toBe('stopped'), {timeout: 5000});
    expect(session.serviceEpoch).not.toBe(epoch);
    expect(session).toEqual(await core.snapshot(id));
  } finally {
    await core.close();
    vi.unstubAllEnvs();
    expect(core.runtime()).toBeNull();
    await rm(dir, {recursive: true, force: true, maxRetries: 4});
  }
}, 45000);

it('连接断开按最后提交序号重连，断号后重新取快照，凭据只走请求头', async () => {
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('回环端口不可用');
  const attempts: Array<{path: string; auth?: string}> = [];
  server.on('connection', (socket, request) => {
    attempts.push({path: request.url ?? '', auth: request.headers.authorization});
    if (attempts.length > 2) return;
    socket.send(JSON.stringify({
      sessionId: 's', serviceEpoch: 'e', schemaVersion: 5, type: 'Answer.Delta',
      committedSeq: attempts.length === 1 ? 2 : 5, payload: {},
    }));
    if (attempts.length === 1) socket.close();
  });
  let reads = 0;
  const close = watchSession('ws://127.0.0.1:' + address.port, 'Bearer test-only', 's',
      async () => ({
        sessionId: 's', serviceEpoch: 'e', status: 'active', scenario: 'general',
        startedAt: '', committedSeq: ++reads === 1 ? 1 : 5, questionCount: 0, questions: [],
        triggerMode: 'auto', candidates: [], grants: [], translations: {},
        translation: {enabled: false, targetLanguage: 'zh-CN', source: 'system'},
        tracks: [], segments: [],
      }), () => {});
  try {
    await vi.waitFor(() => expect(attempts.length).toBe(3), {timeout: 4000});
    expect(attempts.map(({path}) => new URL(path, 'http://localhost')
        .searchParams.get('afterSeq'))).toEqual(['1', '2', '5']);
    expect(attempts.every(({path, auth}) => !path.includes('test-only') &&
        auth === 'Bearer test-only')).toBe(true);
    expect(reads).toBe(2);
  } finally {
    close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
