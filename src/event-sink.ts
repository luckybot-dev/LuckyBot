import type { PipelineEvent } from './projection/reduce';
import type { RenderedContext } from './rendering/types';

export interface EventSink {
  persist(event: PipelineEvent): void;
  publish(event: PipelineEvent, options?: {
    hydrateAltText?: boolean;
    // false: publish without waking Driver. The bot's own messages always
    // reach Driver's context; they cannot wake it.
    notifyDriver?: boolean;
  }): RenderedContext | undefined;
  accept(event: PipelineEvent, options?: {
    hydrateAltText?: boolean;
    notifyDriver?: boolean;
  }): RenderedContext | undefined;
}

export const createEventSink = (deps: {
  configuredChatIds: ReadonlySet<string>;
  persistEvent: (event: PipelineEvent) => void;
  hydrateAltText: (event: PipelineEvent) => void;
  pushPipelineEvent: (chatId: string, event: PipelineEvent) => RenderedContext;
  handleDriverEvent: (chatId: string, context: RenderedContext) => void;
}): EventSink => {
  const persisted = new WeakSet<PipelineEvent>();
  const published = new WeakMap<PipelineEvent, RenderedContext>();
  const notified = new WeakSet<PipelineEvent>();

  const persist = (event: PipelineEvent): void => {
    if (persisted.has(event)) return;
    deps.persistEvent(event);
    persisted.add(event);
  };

  const publish: EventSink['publish'] = (event, options = {}) => {
    if (!deps.configuredChatIds.has(event.chatId)) return undefined;
    let context = published.get(event);
    if (!context) {
      if (options.hydrateAltText !== false) deps.hydrateAltText(event);
      context = deps.pushPipelineEvent(event.chatId, event);
      published.set(event, context);
    }
    // The bot's own sends never wake Driver (the scheduler only wakes on
    // input from others), but Driver's context must hold them at once: Feishu
    // never echoes a bot's own message, so with `notifyDriver: false` the send
    // stayed out of Driver's context until the next external event. A wake-up
    // started in between ran without it, took the start of the previous turn
    // as the bot's last action, and on 2026-12-14 sent the same reply three
    // times after another bot quoted the address it had just answered.
    const ownSend = event.type === 'message' && event.isSelfSent === true;
    if ((options.notifyDriver !== false || ownSend) && !notified.has(event)) {
      deps.handleDriverEvent(event.chatId, context);
      notified.add(event);
    }
    return context;
  };

  const accept: EventSink['accept'] = (event, options) => {
    persist(event);
    return publish(event, options);
  };

  return { persist, publish, accept };
};
