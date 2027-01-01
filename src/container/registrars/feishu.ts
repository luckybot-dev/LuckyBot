import { createFeishuAdapter } from '../../../plugins/src/adapters';
import { requireFeishuConfig } from '../../config/config';
import { canonicalMessageExists, hasEventDedupKey, loadEventsByMessageIds, persistDedupedEvent } from '../../db';
import type { Registrar } from '../registrar';
import { TOKENS } from '../tokens';

// Identity is prepared before Pipeline and EventSink exist. Resolve those two
// only when live ingress or an outbound self-event first needs them.
export const registerFeishu = ({ get, register }: Registrar): void => {
  register(TOKENS.FEISHU_ADAPTER, () => {
    const db = get(TOKENS.DB);
    return createFeishuAdapter(requireFeishuConfig(get(TOKENS.CONFIG)), {
      logger: get(TOKENS.LOGGER),
      configuredChatIds: get(TOKENS.CONFIGURED_CHAT_IDS),
      fallbackName: (chat, id) => get(TOKENS.PIPELINE).getIC(chat)?.users.get(id)?.user.displayName,
      hasDedupKey: (chat, key) => hasEventDedupKey(db, chat, key),
      persist: (event, key) => persistDedupedEvent(db, event, key),
      publish: (event, options) => { get(TOKENS.EVENT_SINK).publish(event, options); },
      messageExists: (chat, id) => canonicalMessageExists(db, chat, id),
      loadMessageAttachments: (chat, id) => {
        const events = loadEventsByMessageIds(db, chat, [id]);
        if (events.some(event => event.type === 'delete')) return undefined;
        return events.find(event => event.type === 'message')?.attachments;
      },
    });
  });
};
