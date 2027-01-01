import { createTelegramAdapter } from '../../../plugins/src/adapters';
import { requireTelegramConfig, resolveChatConfig } from '../../config/config';
import {
  loadCompaction,
  loadEvents,
  loadEventsWithId,
  loadImageAltTextByHash,
  loadKnownChatIds,
  loadLatestMessageContent,
  loadMessageAttachments,
  messageExists,
  persistMessage,
  persistMessageDelete,
  persistMessageEdit,
  updateEventAttachments,
} from '../../db';
import { findModerationSender, loadModerationMessageIds } from '../../db/moderation';
import { createWorkspaceReader } from '../../driver/read-workspace-file';
import { createMediaBackfill } from '../../media/backfill';
import { createIngressTransform } from '../../media/ingress';
import type { Registrar } from '../registrar';
import { TOKENS } from '../tokens';

export const registerTelegram = ({ get, register }: Registrar): void => {
  register(TOKENS.TELEGRAM_ADAPTER, () => {
    const config = get(TOKENS.CONFIG);
    const db = get(TOKENS.DB);
    const logger = get(TOKENS.LOGGER);
    // Identity precedes replay. The sink and transforms depend on the selected
    // adapter, so resolve them only after live ingress begins.
    let transform: ReturnType<typeof createIngressTransform> | undefined;
    return createTelegramAdapter(requireTelegramConfig(config), {
      logger,
      initialChatIds: loadKnownChatIds(db),
      hydrateAttachments: (...args) => {
        transform ??= createIngressTransform(get(TOKENS.MEDIA_RUNTIME), logger.withContext('media:ingress'));
        return transform(...args);
      },
      eventSink: {
        persist: event => { get(TOKENS.EVENT_SINK).persist(event); },
        publish: (event, options) => { get(TOKENS.EVENT_SINK).publish(event, options); },
        accept: (event, options) => { get(TOKENS.EVENT_SINK).accept(event, options); },
      },
      messageStore: {
        loadLatestMessageContent: (chatId, messageId) => loadLatestMessageContent(db, chatId, messageId),
        persistMessage: message => persistMessage(db, message),
        persistMessageEdit: edit => persistMessageEdit(db, edit),
        persistMessageDelete: deletion => persistMessageDelete(db, deletion),
      },
      handleTyping: get(TOKENS.DRIVER_INPUT_BUS).handleTyping,
      messageExists: (chatId, messageId) => messageExists(db, chatId, messageId),
      loadMessageAttachments: (chatId, messageId) => loadMessageAttachments(db, chatId, messageId),
      readWorkspaceFile: createWorkspaceReader(get(TOKENS.RUNTIME_CONFIG)),
      moderation: {
        findSender: (chatId, messageId) => findModerationSender(db, chatId, messageId),
        loadMessageIds: (chatId, userId) => loadModerationMessageIds(db, chatId, userId),
        enabledChatIds: new Set(get(TOKENS.CHAT_IDS).filter(chatId => resolveChatConfig(config, chatId).tools.banSpammer)),
      },
      runPostStartup: () => {
        const pipeline = get(TOKENS.PIPELINE);
        const media = get(TOKENS.MEDIA_RUNTIME);
        const download = get(TOKENS.DRIVER_PLATFORM).downloadMessageMedia!;
        return createMediaBackfill({
          downloadMessageMedia: (chat, id) => download(chat, id, 0),
          animationResolvers: media.animationResolvers,
          customEmojiResolvers: media.customEmojiResolvers,
          animationMaxFrames: media.animationMaxFrames,
          hasAltText: hash => loadImageAltTextByHash(db, hash) != null,
          loadCompaction: chatId => loadCompaction(db, chatId),
          loadEvents: (chatId, afterMs) => loadEvents(db, chatId, afterMs),
          loadEventsWithId: (chatId, afterMs) => loadEventsWithId(db, chatId, afterMs),
          updateEventAttachments: (eventId, attachments) => updateEventAttachments(db, eventId, attachments),
          hydrateAltText: media.hydrateAltText,
          replayChat: (chatId, events) => pipeline.replayChat(chatId, events),
          logger: get(TOKENS.LOGGER),
        }).run();
      },
    });
  });
};
