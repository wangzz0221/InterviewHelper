/** 注入仅供测试的密文映射，覆盖真实文件读写，不依赖 Electron 或系统用户密钥。 */
import {randomBytes} from 'node:crypto';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {WebSocketServer, type WebSocket} from 'ws';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {ASR_DEFAULTS, type AsrInput} from '../src/bridge';
import {AsrCredentials, CredentialError, CredentialStore, CredentialVault, safeMask,
  validateDirectory} from '../src/main/credentialVault';
import {CoreSupervisor} from '../src/main/coreSupervisor';
import {project, type ViewSnapshot} from '../src/renderer/stream';

let dir: string;
const secret = 'synthetic-local-test-1234';
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'shida-credentials-'));
  vi.stubEnv('APPDATA', dir);
  vi.stubEnv('LOCALAPPDATA', dir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  // 只回收本测试创建的独立目录。
  if (dir.startsWith(join(tmpdir(), 'shida-credentials-'))) await rm(dir, {recursive: true});
});

function fixture() {
  const path = join(dir, 'asr.bin');
  const sealed = new Map<string, string>();
  const cipher = {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((text: string) => {
      const bytes = randomBytes(32);
      sealed.set(bytes.toString('hex'), text);
      return bytes;
    }),
    decryptString: vi.fn((bytes: Buffer) => sealed.get(bytes.toString('hex'))!),
  };
  const store = new CredentialStore(path, cipher);
  const provider = {
    get: vi.fn(async () => ({...ASR_DEFAULTS, configured: false})),
    put: vi.fn(async (config: Required<AsrInput>) => ({
      ...config, configured: !!config.apiKey, maskedKey: config.apiKey ? '••••••••1234' : undefined,
    })),
  };
  return {path, cipher, store, provider, asr: new AsrCredentials(provider, store)};
}

it('仅展示八点或旧四星掩码；脱敏值不能作为新密钥持久化', async () => {
  const {asr, provider} = fixture();
  expect(safeMask('****1234')).toBe('****1234');
  expect(safeMask('••••••••')).toBe('••••••••');
  expect(safeMask('••••••••Az!4')).toBe('••••••••Az!4');
  expect(safeMask('••••••••Az 4')).toBeUndefined();
  expect(safeMask(secret)).toBeUndefined();
  await expect(asr.save({apiKey: '••••••••1234'})).rejects.toThrow('ASR_INVALID');
  expect(provider.put).not.toHaveBeenCalled();
});

it('先校验再加密，落盘无明文，返回值不透传多余字段，重启后恢复并可清除', async () => {
  const {asr, path, cipher, provider, store} = fixture();
  await asr.restore();
  expect(provider.put).not.toHaveBeenCalled();
  const result = await asr.save({apiKey: secret});
  expect(provider.put).toHaveBeenCalledBefore(cipher.encryptString);
  expect(result).toEqual({...ASR_DEFAULTS, configured: true, maskedKey: '••••••••1234'});
  expect((await readFile(path)).includes(secret)).toBe(false);
  expect(await readdir(dir)).toEqual(['asr.bin']);
  const restarted = new AsrCredentials(provider, store);
  await restarted.restore();
  expect(cipher.decryptString).toHaveBeenCalledOnce();
  expect(provider.put).toHaveBeenLastCalledWith({...ASR_DEFAULTS, apiKey: secret});
  await restarted.save({model: 'new-model'});
  expect(provider.put).toHaveBeenLastCalledWith({...ASR_DEFAULTS, apiKey: secret, model: 'new-model'});
  expect(await restarted.clear()).toEqual({...ASR_DEFAULTS, configured: false});
  expect(provider.put).toHaveBeenLastCalledWith({...ASR_DEFAULTS, apiKey: ''});
  expect(await readdir(dir)).toEqual([]);
});

it('三槽独立密封与换址校验，真实 Core 重启后恢复，落盘失败回滚，单槽损坏不拖累其他槽', async () => {
  const {cipher} = fixture();
  const core = new CoreSupervisor(() => {}, new CredentialVault(dir, cipher));
  const root = resolve('../../services/core');
  const generation = {preset: 'custom' as const, baseUrl: 'https://chat.invalid/v1', model: 'answer'};
  const vector = {mode: 'cloud' as const, baseUrl: 'https://vectors.invalid/v1', model: 'embedding'};
  const secrets = [secret, 'only-test-generation', 'only-test-vectors'];
  try {
    await core.start(root, dir);
    await core.asr.save({apiKey: secret});
    const chat = await core.llm.save({...generation, apiKey: secrets[1]});
    await expect(core.embedding.save(vector)).rejects.toThrow('MODEL_KEY_REQUIRED');
    const index = await core.embedding.save({...vector, apiKey: secrets[2]});
    expect(chat.configured && index.cloudConfigured).toBe(true);
    expect(chat.maskedKey).toBe('••••••••tion');
    expect(index.maskedKey).toBe('••••••••tors');
    await expect(core.llm.save({...generation, apiKey: chat.maskedKey})).rejects.toThrow('MODEL_INVALID');
    await expect(core.embedding.save({...vector, apiKey: index.maskedKey})).rejects.toThrow('MODEL_INVALID');
    expect(chat).not.toHaveProperty('apiKey');
    expect(index).not.toHaveProperty('apiKey');
    for (const [i, name] of ['asr', 'llm', 'embedding'].entries()) {
      const bytes = await readFile(join(dir, name + '.bin'));
      const decoded = cipher.decryptString(bytes);
      for (const [j, key] of secrets.entries()) {
        expect(bytes.includes(key)).toBe(false);
        expect(decoded.includes(key)).toBe(i === j);
      }
    }
    await expect(core.llm.save({...generation, preset: 'deepseek'})).rejects.toThrow('MODEL_KEY_REQUIRED');
    await expect(core.llm.save({...generation, baseUrl: vector.baseUrl})).rejects.toThrow('MODEL_KEY_REQUIRED');
    await expect(core.embedding.save({...vector, baseUrl: generation.baseUrl})).rejects.toThrow('MODEL_KEY_REQUIRED');
    cipher.encryptString.mockImplementationOnce(() => { throw new Error('加密失败'); });
    await expect(core.llm.save({...generation, model: 'other'})).rejects.toThrow('ASR_STORAGE_FAILED');
    expect(await core.llm.status()).toEqual(chat);
    await core.close();
    await core.start(root, dir);
    expect((await core.asr.status()).configured).toBe(true);
    expect(await core.llm.status()).toEqual(chat);
    expect(await core.embedding.status()).toEqual(index);
    await core.close();
    // 即使两个文件是同一系统账户加密的，槽名错配时也不可跨服务注入。
    await writeFile(join(dir, 'llm.bin'), await readFile(join(dir, 'embedding.bin')));
    await core.start(root, dir);
    await expect(core.llm.status()).rejects.toThrow('MODEL_SYNC_FAILED');
    expect(await core.embedding.status()).toEqual(index);
    expect((await core.llm.clear()).configured).toBe(false);
    expect((await core.embedding.clear()).cloudConfigured).toBe(false);
  } finally {
    await core.close();
  }
}, 60000);

it('共用密钥只密封一次，重启恢复，落盘失败回滚，切换为独立后清除问答不影响视觉', async () => {
  const {cipher} = fixture();
  const vault = new CredentialVault(dir, cipher);
  const core = new CoreSupervisor(() => {}, vault);
  const root = resolve('../../services/core');
  const input = {preset: 'custom' as const, baseUrl: 'https://chat.invalid/v1',
    model: 'chat', translationModel: 'translate', visionModel: 'see', thinkingMode: 'max' as const};
  const protect = vi.fn((update: () => ReturnType<typeof core.llm.status>) => update());
  try {
    await core.start(root, dir);
    const chat = await core.llm.saveGeneration(core.vision, {...input, baseUrl: input.baseUrl + '/',
      apiKey: secret}, protect);
    expect(chat.translationModel).toBe('translate');
    expect(protect).toHaveBeenCalledTimes(1);
    const visual = await core.vision.status();
    expect(visual).toMatchObject({model: 'see', maskedKey: chat.maskedKey, configured: true});
    expect(visual.translationModel).toBeUndefined();
    expect(visual.thinkingMode).toBe('max');
    const marker = await vault.file('vision').decrypt();
    expect(marker).toEqual({slot: 'vision', sharedKey: true,
      config: {preset: 'custom', baseUrl: input.baseUrl, model: 'see', thinkingMode: 'max'}});
    await core.close();
    await core.start(root, dir);
    expect(core.vision.sharedKey).toBe(true);
    expect(await core.vision.status()).toEqual(visual);
    await expect(core.llm.saveGeneration(core.vision, {...input, baseUrl: 'https://other.invalid'}, protect))
        .rejects.toThrow('MODEL_KEY_REQUIRED');
    await expect(core.vision.save(input)).rejects.toThrow('MODEL_KEY_REQUIRED');
    vi.spyOn(vault.file('vision'), 'write').mockRejectedValueOnce(new Error('synthetic failure'));
    await expect(core.llm.saveGeneration(core.vision, {...input, apiKey: 'synthetic-rotation-9876',
      model: 'changed', visionModel: 'changed-vision'}, protect)).rejects.toThrow('synthetic failure');
    expect(await core.llm.status()).toEqual(chat);
    expect(await core.vision.status()).toEqual(visual);
    expect(await vault.file('vision').decrypt()).toEqual(marker);
    expect(await vault.file('llm').decrypt()).toMatchObject({config: {model: 'chat', apiKey: secret}});
    await core.llm.saveGeneration(core.vision, {...input, visionModel: ''}, protect);
    expect(core.visionReady()).toBe(false);
    expect((await core.llm.status()).configured).toBe(true);
    await core.llm.saveGeneration(core.vision, input, protect);
    await core.llm.saveGeneration(core.vision, undefined, protect);
    expect(core.visionReady()).toBe(false);
    expect(await vault.file('vision').decrypt()).toBeUndefined();
    expect(await vault.file('llm').decrypt()).toBeUndefined();
    await core.llm.saveGeneration(core.vision, {...input, apiKey: secret}, protect);
    const other = await core.vision.save({...input, model: 'independent', apiKey: 'standalone-5678'});
    expect(core.vision.sharedKey).toBe(false);
    protect.mockClear();
    await core.llm.saveGeneration(core.vision, undefined, protect);
    expect(await core.vision.status()).toEqual(other);
    expect(protect).not.toHaveBeenCalled();
  } finally {
    await core.close();
  }
}, 45000);

it('HARD-10 三份旧密文原样加载，视觉槽独立密封、拒绝串槽和掩码回写', async () => {
  const {cipher} = fixture();
  const vault = new CredentialVault(dir, cipher);
  const core = new CoreSupervisor(() => {}, vault);
  const root = resolve('../../services/core');
  const model = {preset: 'custom' as const, baseUrl: 'https://chat.invalid/v1', model: 'legacy'};
  const legacy = {
    asr: {...ASR_DEFAULTS, apiKey: 'synthetic-asr-1111'},
    llm: {slot: 'llm', config: {...model, apiKey: 'synthetic-chat-2222'}},
    embedding: {slot: 'embedding', config: {mode: 'cloud', baseUrl: 'https://vec.invalid',
      model: 'vector', apiKey: 'synthetic-vec-3333'}},
  };
  const originals = new Map<string, Buffer>();
  for (const [name, config] of Object.entries(legacy)) {
    const path = join(dir, name + '.bin');
    const bytes = cipher.encryptString(JSON.stringify(config));
    originals.set(path, bytes);
    await writeFile(path, bytes);
  }
  try {
    await core.start(root, dir);
    expect(core.visionReady()).toBe(false);
    expect(await core.vision.status()).toMatchObject({preset: 'deepseek', model: 'deepseek-flash'});
    const vision = {...model, baseUrl: 'https://vision.invalid/v1', customName: 'SiliconFlow'};
    const saved = await core.vision.save({...vision, apiKey: 'synthetic-vision-4444'});
    expect(core.visionReady()).toBe(true);
    expect(saved.customName).toBe(vision.customName);
    for (const customName of ['a'.repeat(41), 'a\n', 'a\u200b', '  ', '前缀synthetic-vision-4444']) {
      await expect(core.vision.save({...vision, customName})).rejects.toThrow('MODEL_INVALID');
    }
    expect(saved.maskedKey).toBe('••••••••4444');
    await expect(core.vision.save({...vision, apiKey: saved.maskedKey})).rejects.toThrow('MODEL_INVALID');
    await expect(core.vision.save(model)).rejects.toThrow('MODEL_KEY_REQUIRED');
    await core.close();
    await core.start(root, dir);
    const states = await Promise.all([core.asr.status(), core.llm.status(),
      core.embedding.status(), core.vision.status()]);
    expect(core.visionReady()).toBe(true);
    expect(states[3].customName).toBe(vision.customName);
    expect(states.map(s => s.maskedKey)).toEqual(['••••••••1111', '••••••••2222',
      '••••••••3333', '••••••••4444']);
    for (const [path, bytes] of originals) expect(await readFile(path)).toEqual(bytes);
    const file = join(dir, 'vision.bin');
    expect((await readFile(file)).includes(vision.customName)).toBe(false);
    expect(cipher.decryptString(await readFile(file))).toContain(vision.customName);
    expect((await readFile(file)).includes('synthetic-vision')).toBe(false);
    await writeFile(file, await readFile(join(dir, 'llm.bin')));
    await core.vision.restore();
    await expect(core.vision.status()).rejects.toThrow('MODEL_SYNC_FAILED');
    expect((await core.llm.status()).maskedKey).toBe('••••••••2222');
  } finally {
    await core.close();
  }
}, 45000);

it('目录不接收 UNC；真实 Core 验证受控文件、试搜、面试包版本冻结与提示词预览', async () => {
  expect(() => validateDirectory('//server/share')).toThrow('MODEL_INVALID');
  expect(() => validateDirectory('\\\\server\\share')).toThrow('MODEL_INVALID');
  const {cipher} = fixture();
  const core = new CoreSupervisor(() => {}, new CredentialVault(dir, cipher));
  const api = core.management;
  try {
    await core.start(resolve('../../services/core'), dir);
    await expect(core.embedding.save({mode: 'local'}, '//server/share')).rejects.toThrow('MODEL_INVALID');
    const unsafe = {mode: 'local' as const, localModelDir: 'D:/other'};
    await expect(core.embedding.save(unsafe)).rejects.toThrow('MODEL_INVALID');
    const local = await core.embedding.save({mode: 'local'}, join(dir, 'offline-model'));
    expect(local.localModelDir).toBe('offline-model');
    expect(local.localModelReady).toBe(false);
    expect((await api.modelDownloadStatus()).state).toBe('idle');
    const target = await api.createPackage({name: '岗位'});
    const file = join(dir, '项目.md');
    await writeFile(file, '# 检索评测\n混合检索召回率提升 9%。');
    const doc = await core.importFile(file, {docKind: 'project', bindPackageId: target.packageId});
    expect(doc.fileName).toBe('项目.md');
    expect((await api.getDocumentDetail(doc.documentId)).chunks[0].text).toContain('召回率');
    await expect(core.importFile(file + '.exe', {docKind: 'resume'})).rejects.toThrow('FILE_INVALID');
    const pkg = await api.getPackage(target.packageId);
    expect(pkg.documentVersionIds).toEqual([doc.versionId]);
    expect(pkg.revision).toBe(target.revision + 1);
    const updated = await api.updatePackage({...pkg, packagePrompt: '突出评测', defaultTriggerMode: 'semi'});
    const {packageId} = updated;
    const layers = await api.getPrompts();
    expect((await api.previewPrompts({layers, packageId})).effective).toContain('突出评测');
    expect((await api.searchLibrary({packageId, query: '召回率'}))[0].documentId).toBe(doc.documentId);
    const payload = {packageId, scenario: 'general', triggerMode: 'manual' as const};
    await core.command({commandId: 'pre', type: 'Session.Preflight', payload});
    const start = await core.command<'Session.Start'>({commandId: 'go', type: 'Session.Start', payload});
    await api.updatePackage({...updated, name: '新版本'});
    const snapshot = await core.snapshot(start.sessionId);
    expect(snapshot.packageVersionId).toBe(updated.versionId);
    expect(snapshot.triggerMode).toBe('manual');
    await api.revokeDocument(doc.documentId);
    expect(await api.searchLibrary({packageId, query: '召回率'})).toEqual([]);
  } finally {
    await core.close();
  }
}, 30000);

it('旧密文只读补齐 800 毫秒，无需重填密钥即可分别修改阈值和模型', async () => {
  const {asr, path, store, cipher, provider} = fixture();
  const legacy = {apiKey: secret, endpoint: 'wss://example.invalid/asr', model: 'legacy-model'};
  const bytes = cipher.encryptString(JSON.stringify(legacy));
  await writeFile(path, bytes);
  await asr.restore();
  expect(provider.put).toHaveBeenCalledWith({...legacy, silenceDurationMs: 800});
  expect(await readFile(path)).toEqual(bytes);

  const status = await asr.save({silenceDurationMs: 700});
  expect(status).toEqual({configured: true, maskedKey: '••••••••1234', endpoint: legacy.endpoint,
    model: legacy.model, silenceDurationMs: 700});
  expect(await store.read()).toEqual({...legacy, silenceDurationMs: 700});
  await asr.save({model: 'next-model'});
  expect(await store.read()).toEqual({...legacy, silenceDurationMs: 700, model: 'next-model'});
  await expect(asr.save({endpoint: ASR_DEFAULTS.endpoint, silenceDurationMs: 800}))
      .rejects.toThrow('ASR_KEY_REQUIRED');
  expect(provider.put).toHaveBeenCalledTimes(3);
});

it('安全存储不可用时拒绝保存，不发请求也不写明文', async () => {
  const {cipher, asr, provider} = fixture();
  cipher.isEncryptionAvailable.mockReturnValue(false);
  await expect(asr.save({apiKey: secret})).rejects.toThrow('ASR_STORAGE_UNAVAILABLE');
  expect(provider.put).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});

it('更换端点不复用旧密钥，409 不覆盖或清除原密文', async () => {
  const {asr, provider, path} = fixture();
  await asr.save({apiKey: secret});
  const before = await readFile(path);
  await expect(asr.save({endpoint: 'wss://example.invalid'})).rejects.toThrow('ASR_KEY_REQUIRED');
  provider.put.mockRejectedValue(new CredentialError('ASR_CONFLICT'));
  await expect(asr.clear()).rejects.toThrow('ASR_CONFLICT');
  await expect(asr.save({apiKey: 'replacement'})).rejects.toThrow('ASR_CONFLICT');
  expect(await readFile(path)).toEqual(before);
});

it('加密失败后回退内存配置，不传播包含密码的底层异常', async () => {
  const {asr, provider, cipher} = fixture();
  cipher.encryptString.mockImplementation(() => { throw new Error(secret); });
  await expect(asr.save({apiKey: secret})).rejects.toThrow(/^ASR_STORAGE_FAILED$/);
  expect(provider.put).toHaveBeenLastCalledWith({...ASR_DEFAULTS, apiKey: ''});
  expect(await readdir(dir)).toEqual([]);
});

it('恢复、清除串行执行，连接恢复时不重复写入已有内存配置', async () => {
  const {asr, provider} = fixture();
  await asr.save({apiKey: secret});
  provider.get.mockResolvedValueOnce({...ASR_DEFAULTS, configured: true});
  await asr.restore();
  expect(provider.put).toHaveBeenCalledOnce();
  await Promise.all([asr.restore(), asr.clear()]);
  expect(provider.put).toHaveBeenLastCalledWith({...ASR_DEFAULTS, apiKey: ''});
  expect(await readdir(dir)).toEqual([]);
});

it('跨进程：Core 重启同步密钥，模拟双轨通过本机识别端投影临时句、定稿、修订和电平', async () => {
  const {cipher} = fixture();
  const core = new CoreSupervisor(() => {}, new CredentialVault(dir, cipher));
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  const peers: WebSocket[] = [];
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('本机测试端口不可用');
    const endpoint = 'ws://127.0.0.1:' + address.port + '/asr';
    server.on('connection', (socket, request) => {
      if (request.headers['x-api-key'] !== secret || request.url !== '/asr') {
        socket.close();
        return;
      }
      peers.push(socket);
      socket.on('message', raw => {
        const data: {type: string} = JSON.parse(raw.toString());
        if (data.type === 'session.create') socket.send(JSON.stringify({type: 'session.created'}));
        if (data.type === 'session.close') socket.send(JSON.stringify({type: 'session.closed'}));
      });
    });
    const coreDir = resolve('../../services/core');
    await core.start(coreDir, dir);
    expect((await core.asr.status()).configured).toBe(false);
    expect(await core.management.probeAsr()).toEqual({ok: false, message: '未配置语音识别密钥'});
    await core.asr.save({apiKey: secret, endpoint});
    const saved = await core.asr.save({silenceDurationMs: 600});
    expect(saved).toEqual({...ASR_DEFAULTS, endpoint, silenceDurationMs: 600,
      configured: true, maskedKey: '••••••••1234'});
    await core.close();
    await core.start(coreDir, dir);
    expect(await core.asr.status()).toEqual(saved);
    expect(peers).toHaveLength(0);
    // 探测只使用本机模拟握手，连接结束后再启动两条真实的回环音轨。
    expect(await core.management.probeAsr()).toEqual({ok: true, message: '豆包语音服务可用'});
    expect(peers).toHaveLength(1);
    await vi.waitFor(() => expect(peers[0].readyState).toBe(3));
    peers.length = 0;
    const start = await core.command<'Session.Start'>({
      type: 'Session.Start', commandId: 'start', payload: {},
    });
    const {sessionId} = start;
    let view: ViewSnapshot = start.result;
    let connected = false;
    core.subscribe(sessionId, event => {
      if (event.kind === 'connection') connected = event.connected;
      view = project(view, event);
    });
    await vi.waitFor(() => expect(connected).toBe(true), {timeout: 4000});
    for (const source of ['system', 'mic'] as const) {
      await core.command({type: 'Track.Start', sessionId, commandId: source,
        payload: {source, mockMode: true}});
    }
    await vi.waitFor(() => expect(view.tracks.filter(track =>
      track.status === 'running' && track.level > 0)).toHaveLength(2), {timeout: 5000});
    await expect(core.asr.clear()).rejects.toThrow('ASR_CONFLICT');
    const prefix = 'conversation.item.input_audio_transcription.';
    for (const peer of peers) peer.send(JSON.stringify({
      type: prefix + 'partial', item_id: 'same', partial_transcript: '临时句',
    }));
    await vi.waitFor(() => expect(view.partials).toHaveLength(2));
    peers.forEach((peer, i) => peer.send(JSON.stringify({
      type: prefix + 'completed', item_id: 'same', transcript: i ? '本人' : '面试官',
    })));
    await vi.waitFor(() => expect(view.segments).toHaveLength(2));
    expect(view.partials).toBeUndefined();
    const system = view.segments.find(item => item.source === 'system')!;
    expect(system.text).toBe('面试官');
    await core.command({type: 'Transcript.Correct', commandId: 'correct', sessionId,
      payload: {segmentId: system.segmentId, expectedRevision: 1, text: '已修订'}});
    await vi.waitFor(() => expect(view.segments.some(item => item.text === '已修订')).toBe(true));
    await core.command({type: 'Track.SetTranscription', commandId: 'off', sessionId,
      payload: {source: 'mic', enabled: false}});
    await vi.waitFor(() => expect(view.tracks.find(item => item.source === 'mic')?.status).toBe('stopped'));
    expect(view.tracks.find(item => item.source === 'system')?.status).toBe('running');
    expect(view.segments).toHaveLength(2);
    await core.command({type: 'Session.End', commandId: 'end', sessionId, payload: {}});
    expect((await core.asr.clear()).configured).toBe(false);
  } finally {
    await core.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 45000);
