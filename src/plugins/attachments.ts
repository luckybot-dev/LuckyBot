import { AttachmentError, type AttachmentOptions } from '../../plugins/src/sdk';
import type { DriverPlatform } from '../driver/platform';
import type { PipelineEvent } from '../projection/reduce';

export const createAttachmentReader = (deps: {
  resolveId: (chat: string, raw: string) => string;
  load: (chat: string, id: string) => PipelineEvent[];
  blocked: (chat: string) => readonly string[];
  open: NonNullable<DriverPlatform['openAttachment']>;
}) => async (chat: string, raw: string, options: AttachmentOptions) => {
  const { kind, maxBytes, signal } = options;
  signal.throwIfAborted();
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > 100 * 1024 * 1024)
    throw new Error('Invalid attachment limit');
  const id = deps.resolveId(chat, raw);
  const events = deps.load(chat, id);
  const message = events.find(event => event.type === 'message');
  // The archive is ordered by receipt time and row id. Retain the original
  // author for authorization, using the last revision for attachment data.
  const edit = events.findLast(event => event.type === 'edit');
  const attachments = (edit ?? message)?.attachments.filter(a => a.type === kind) ?? [];
  if (!message?.sender || message.chatId !== chat || message.messageId !== id
    || (edit && (edit.chatId !== chat || edit.messageId !== id || (edit.sender && edit.sender.id !== message.sender.id)))
    || deps.blocked(chat).includes(message.sender.id) || events.some(event => event.type === 'delete')
    || attachments.length !== 1)
    throw new Error('No accessible, unambiguous attachment');
  const attachment = attachments[0]!;
  if (options.startSec !== undefined && attachment.duration !== undefined && options.startSec >= attachment.duration)
    throw new AttachmentError('start_outside');
  return await deps.open(id, attachment, { kind, maxBytes, signal });
};
