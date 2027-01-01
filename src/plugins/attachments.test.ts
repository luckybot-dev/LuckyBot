import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { createAttachmentReader } from './attachments';
import type { CanonicalEditEvent, CanonicalMessageEvent } from '../adaptation/types';
import type { PipelineEvent } from '../projection/reduce';

const message: CanonicalMessageEvent = {
  chatId: 'chat', messageId: 'id', type: 'message', receivedAtMs: 1, timestampSec: 1, utcOffsetMin: 0,
  sender: { id: 'sender', displayName: 'Test', isBot: false }, content: [],
  attachments: [{ type: 'video', fileKey: 'old' }],
};
const edit: CanonicalEditEvent = {
  ...message, type: 'edit', sender: undefined, receivedAtMs: 2,
  attachments: [{ type: 'video', fileKey: 'new', duration: 10 }],
};
const opts = { kind: 'video', maxBytes: 10, signal: new AbortController().signal } as const;

const fixture = (events: PipelineEvent[], blocked: string[] = []) => {
  const open = vi.fn(async () => ({ stream: Readable.from([]), mimeType: 'video/mp4' }));
  const read = createAttachmentReader({
    load: () => events, resolveId: () => 'id', blocked: () => blocked, open,
  });
  return { open, read };
};

describe('group attachment access', () => {
  it('only opens the latest attachment and preflights range and size limits', async () => {
    const { open, read } = fixture([message, edit]);
    await expect(read('chat', 'alias', { ...opts, startSec: 10 })).rejects.toMatchObject({ code: 'start_outside' });
    await expect(read('chat', 'alias', { ...opts, maxBytes: Infinity })).rejects.toThrow();
    await expect(read('chat', 'alias', { ...opts, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
    await read('chat', 'alias', { ...opts, startSec: 9 });
    expect(open).toHaveBeenCalledWith('id', edit.attachments[0], opts);
  });

  it('fails closed for blocked, foreign, recalled, ambiguous and removed attachments', async () => {
    const denied: PipelineEvent[][] = [
      [edit], [{ ...message, chatId: 'other' }], [message, { ...edit, attachments: [] }],
      [message, { ...edit, messageId: 'other' }], [message, { ...edit, attachments: [...edit.attachments, ...message.attachments] }],
      [message, edit, { type: 'delete', chatId: 'chat', messageIds: ['id'], receivedAtMs: 3, timestampSec: 3, utcOffsetMin: 0 }],
    ];
    for (const { open, read } of [fixture([message, edit], ['sender']), ...denied.map(events => fixture(events))]) {
      await expect(read('chat', 'alias', opts)).rejects.toThrow();
      expect(open).not.toHaveBeenCalled();
    }
  });
});
