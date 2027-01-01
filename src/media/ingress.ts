import type { Logger } from '@guiiai/logg';

import { canExtractFrames, extractFrames } from './frame-extractor';
import type { MediaRuntime } from './runtime';
import { canGenerateThumbnail, generateThumbnail } from './thumbnail';
import type { Attachment, MessageEntity } from '../../plugins/src/sdk/telegram';

// Called inside the adapter's ordered ingress queue. An enabled transform
// must finish before the message or edit can be committed.
export const createIngressTransform = (options: MediaRuntime, log: Logger) =>
  async (
    download: () => Promise<Buffer | undefined>,
    chatId: string,
    text: string,
    attachments?: Attachment[],
    entities?: MessageEntity[],
  ) => {
    const imageToText = options.imageResolvers.get(chatId);
    const animationToText = options.animationResolvers.get(chatId);
    const customEmojiToText = options.customEmojiResolvers.get(chatId);
    if (attachments) {
      const originalBuffers = new Map<Attachment, Buffer>();
      await Promise.all(attachments.map(async att => {
        if (att.thumbnailWebp || !canGenerateThumbnail(att)) return;
        try {
          const buffer = await download();
          if (buffer) {
            originalBuffers.set(att, buffer);
            att.thumbnailWebp = await generateThumbnail(buffer);
          }
        } catch (error) {
          if (imageToText) throw error;
          log.withError(error).warn('Failed to generate thumbnail');
        }
      }));

      if (imageToText) {
        await Promise.all(attachments.map(async att => {
          if (!att.thumbnailWebp) return;
          const thumbnailBuffer = Buffer.from(att.thumbnailWebp, 'base64');
          const highResBuffer = originalBuffers.get(att);
          await imageToText.resolve(thumbnailBuffer, text, highResBuffer);
        }));
      }

      if (animationToText) {
        const maxFrames = options.animationMaxFrames.get(chatId);
        if (maxFrames == null) throw new Error(`Missing animation maxFrames for chat ${chatId}`);
        await Promise.all(attachments.map(async att => {
          if (!canExtractFrames(att)) return;
          const buffer = await download();
          if (!buffer) throw new Error('Failed to download animation for blocking transform');
          const { frames, cacheKey, frameTimestamps } = await extractFrames(buffer, att, maxFrames);
          att.animationHash = cacheKey;
          await animationToText.resolve({
            cacheKey,
            frames,
            caption: text,
            isSticker: att.type === 'sticker',
            emoji: att.emoji,
            stickerSetName: att.stickerSetName,
            duration: att.duration,
            frameTimestamps,
          });
        }));
      }
    }

    if (customEmojiToText && entities) {
      const items = entities.flatMap(ent => {
        if (ent.type !== 'custom_emoji') return [];
        if (!ent.customEmojiId) throw new Error('Custom emoji entity has no ID');
        return [{
          customEmojiId: ent.customEmojiId,
          fallbackEmoji: text.substring(ent.offset, ent.offset + ent.length),
          stickerSetName: ent.customEmojiSetName,
        }];
      });
      if (items.length > 0) {
        await customEmojiToText.resolve(items);
      }
    }
  };
