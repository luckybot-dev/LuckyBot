import type { Api, Model, MutableModels, ProviderStreams } from '@earendil-works/pi-ai';
import { createModels, createProvider } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';

import type { LlmEndpoint, ProviderFormat } from '../llm/types';

const API_BY_FORMAT: Record<ProviderFormat, { api: Api; streams: () => ProviderStreams }> = {
  'openai-chat': { api: 'openai-completions', streams: openAICompletionsApi },
  'anthropic-messages': { api: 'anthropic-messages', streams: anthropicMessagesApi },
  'responses': { api: 'openai-responses', streams: openAIResponsesApi },
};

export interface WorkModelLimits {
  contextWindow: number;
  maxTokens: number;
}

export interface WorkModelRef {
  provider: string;
  modelId: string;
}

/**
 * One pi-ai provider per LuckyBot model name, built from `config.yaml`.
 *
 * The key is handed to pi-ai through the auth resolver at request time; it is
 * never written to `process.env` (pi-ai's built-in providers read env vars,
 * which would leak into every child process, the sandbox shell included) and
 * never reaches the sandbox, which only runs `sandbox-exec` argv.
 *
 * `extraBody` and `forceToolChoice` have no pi-ai equivalent and are not
 * forwarded; the work loop picks its own tool use.
 */
export const createWorkModels = (
  endpoints: Readonly<Record<string, LlmEndpoint>>,
  limits: WorkModelLimits,
): { models: MutableModels; refFor: (name: string) => WorkModelRef } => {
  const models = createModels();
  for (const [name, endpoint] of Object.entries(endpoints)) {
    const { api, streams } = API_BY_FORMAT[endpoint.apiFormat];
    const model: Model<Api> = {
      id: endpoint.model,
      name,
      api,
      provider: name,
      baseUrl: endpoint.apiBaseUrl,
      input: (endpoint.maxImagesAllowed ?? 0) > 0 ? ['text', 'image'] : ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: true,
      // pi-ai drops `xhigh`/`max` to `high` unless the model maps them; pass
      // both through so `tools.work.thinkingLevel` reaches the endpoint as set.
      thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
      contextWindow: limits.contextWindow,
      maxTokens: limits.maxTokens,
    };
    const apiKey = endpoint.apiKey;
    models.setProvider(createProvider({
      id: name,
      baseUrl: endpoint.apiBaseUrl,
      auth: {
        apiKey: {
          name: 'config.yaml',
          resolve: async () => ({ auth: { apiKey }, source: 'config.yaml' }),
        },
      },
      models: [model],
      api: streams(),
    }));
  }
  const refFor = (name: string): WorkModelRef => {
    const endpoint = endpoints[name];
    if (!endpoint) throw new Error(`Unknown model "${name}" — not found in models registry`);
    return { provider: name, modelId: endpoint.model };
  };
  return { models, refFor };
};
