import { plugins } from '../../../plugins/src/index';
import { mergeChatConfig } from '../../config/config';
import { loadEventsByMessageIds, loadMessageIds } from '../../db';
import { createAttachmentReader } from '../../plugins/attachments';
import { createPluginHost } from '../../plugins/host';
import { createMessageIdResolver } from '../../rendering';
import type { Registrar } from '../registrar';
import { TOKENS } from '../tokens';

export const registerPlugins = ({ get, register }: Registrar): void => {
  register(TOKENS.PLUGIN_HOST, () => {
    const config = get(TOKENS.CONFIG);
    const pipeline = get(TOKENS.PIPELINE);
    const resolveId = createMessageIdResolver({
      aliasingEnabled: chatId => pipeline.getRenderParams(chatId).aliasMessageIds === true,
      context: chatId => pipeline.getIC(chatId),
      persistedMessageIds: chatId => loadMessageIds(get(TOKENS.DB), chatId),
    });
    const platform = get(TOKENS.DRIVER_PLATFORM);
    return createPluginHost({
      config,
      openAttachment: platform.openAttachment && createAttachmentReader({
        resolveId,
        load: (chat, id) => loadEventsByMessageIds(get(TOKENS.DB), chat, [id]),
        blocked: chat => mergeChatConfig(config, chat).blockedUserIds,
        open: platform.openAttachment,
      }),
      eventSink: get(TOKENS.EVENT_SINK),
      logger: get(TOKENS.LOGGER),
      plugins,
      pipeline,
      memoryBackend: get(TOKENS.MEMORY_BACKEND),
      // Lazy: the manager is built from Driver-side services, so resolve it at
      // first use rather than while constructing the host.
      backgroundTask: {
        tasks: get(TOKENS.PLUGIN_TOOL_TASKS),
        startTask: (typeName, sessionId, params, intention, timeoutMs) =>
          get(TOKENS.BACKGROUND_TASK_MANAGER).startTask(typeName, sessionId, params, intention, timeoutMs),
      },
    });
  });
};
