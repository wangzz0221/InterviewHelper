/** 主进程清除配置与界面切换服务商共用同一份默认值，不在此保存凭据。 */
import type {LlmPreset, LlmProviderStatus} from '@shida/contracts';
import type {LlmInput} from './bridge';

export const presets = {
  deepseek: {name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1',
    chat: 'deepseek-chat', vision: 'deepseek-flash'},
  qwen: {name: 'Qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    chat: 'qwen-flash', vision: 'qwen3-vl-flash'},
  kimi: {name: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1',
    chat: 'moonshot-v1-8k', vision: 'moonshot-v1-8k-vision-preview'},
  glm: {name: 'GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    chat: 'glm-4-flash', vision: 'glm-4v-flash'},
  openai: {name: 'OpenAI', baseUrl: 'https://api.openai.com/v1',
    chat: 'gpt-4o-mini', vision: 'gpt-4o-mini'},
  custom: {name: '自定义 API', baseUrl: '', chat: '', vision: ''},
} satisfies Record<LlmPreset, {name: string; baseUrl: string; chat: string; vision: string}>;

/** 每次切换都新建草稿，防止留用上一服务的地址、名称或翻译模型。 */
export function modelDefaults(preset: LlmPreset, vision: boolean): LlmInput {
  const row = presets[preset];
  return {preset, baseUrl: row.baseUrl, model: vision ? row.vision : row.chat};
}

/** 仅自定义接口允许替换展示名称。 */
export function providerName(status: LlmProviderStatus): string {
  return (status.preset === 'custom' && status.customName) || presets[status.preset].name;
}
