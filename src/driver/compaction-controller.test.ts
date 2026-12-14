import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import { signal } from 'alien-signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./compaction', async importOriginal => ({
  ...(await importOriginal<typeof import('./compaction')>()),
  runCompaction: vi.fn(),
}));

import { runCompaction } from './compaction';
import { COMPACTION_RETRY_BASE_MS, createCompactionController } from './compaction-controller';
import { DEFAULT_TURN_BUDGET } from './turn-loop';
import type { CompactionSessionMeta, TurnResponseV2 } from './types';
import { DEFAULT_MEMORY_CONFIG } from '../memory/types';
import type { RenderedContext } from '../rendering/types';

initLogger(LogLevel.Error, Format.Pretty);

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

const context = (receivedAtMs: number): RenderedContext => [{
  receivedAtMs,
  content: [{ type: 'text', text: 'long context' }],
}];

const meta = (cursor: number): CompactionSessionMeta => ({
  oldCursorMs: 0,
  newCursorMs: cursor,
  summary: `summary ${cursor}`,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

const makeController = (
  rendered: ReturnType<typeof signal<RenderedContext>>,
  overrides: {
    compaction?: { maxContextEstTokens: number; workingWindowEstTokens: number };
    turnResponses?: TurnResponseV2[];
    compactionMeta?: CompactionSessionMeta;
  } = {},
) =>
  createCompactionController({
    chatId: 'chat',
    chatConfig: {
      primary: {
        model: { apiBaseUrl: 'mock', apiKey: 'key', model: 'model', apiFormat: 'openai-chat' },
        turnBudget: DEFAULT_TURN_BUDGET,
        reasoningReplayTurns: 3,
      },
      systemFiles: [],
      sendTypingAction: false,
      blockedUserIds: [],
      debounce: { initialDelayMs: 1, typingExtendMs: 1, maxDelayMs: 1 },
      compaction: overrides.compaction ?? { maxContextEstTokens: 1, workingWindowEstTokens: 1 },
      probe: { model: { apiBaseUrl: 'mock', apiKey: 'key', model: 'probe', apiFormat: 'openai-chat' }, timeoutMs: 1_000, contextEstTokens: 20_000, summaryMaxEstTokens: 20_000 },
      participation: { style: 'normal', brakeMessages10m: 10, cooldownSec: 0, maxPerHour: 0, botRounds: 2, botInteraction: 'requested' },
      memory: DEFAULT_MEMORY_CONFIG,
      imageToText: { enabled: false, maxConcurrency: 1 },
      animationToText: { enabled: false, maxFrames: 1, maxConcurrency: 1 },
      customEmojiToText: { enabled: false, maxFrames: 1, maxConcurrency: 1 },
      plugins: {},
      tools: { banSpammer: false, bash: { enabled: true, backgroundThresholdSec: 10, requireMaintainer: true, maintainerWindowSec: 600 }, work: { enabled: false, modelName: 'm', maxTurns: 30, timeoutMs: 1_800_000 } },
    },
    context: rendered,
    compactionMeta: signal<CompactionSessionMeta | null>(overrides.compactionMeta ?? null),
    loadTurnResponses: async () => overrides.turnResponses ?? [],
    persistCompaction: vi.fn(),
    setCompactCursor: () => rendered(),
    log: useLogger('compaction-controller-test'),
  });

describe('createCompactionController', () => {
  beforeEach(() => {
    vi.mocked(runCompaction).mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('rechecks the latest context after a running compaction settles', async () => {
    vi.useFakeTimers();
    const first = deferred<CompactionSessionMeta>();
    vi.mocked(runCompaction)
      .mockImplementationOnce(async () => await first.promise)
      .mockResolvedValueOnce(meta(2));
    const rendered = signal(context(1));
    const controller = makeController(rendered);

    await vi.advanceTimersByTimeAsync(0);
    expect(runCompaction).toHaveBeenCalledTimes(1);
    rendered(context(2));
    first.resolve(meta(1));
    await Promise.resolve();
    await Promise.resolve();
    await vi.runOnlyPendingTimersAsync();
    expect(runCompaction).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it('latches failed compactions with exponential backoff and resets on success', async () => {
    vi.useFakeTimers();
    vi.mocked(runCompaction)
      .mockRejectedValueOnce(new Error('provider down 1'))
      .mockRejectedValueOnce(new Error('provider down 2'))
      .mockResolvedValue(meta(1));
    const rendered = signal(context(1));
    const controller = makeController(rendered);
    const advance = async (ms: number): Promise<void> => {
      await vi.advanceTimersByTimeAsync(ms);
      await Promise.resolve();
      await Promise.resolve();
    };

    await advance(0);
    expect(runCompaction).toHaveBeenCalledTimes(1);
    expect(controller.consecutiveFailures()).toBe(1);

    // Inside the 5-minute latch a new context does not retry.
    rendered(context(2));
    await advance(1_000);
    expect(runCompaction).toHaveBeenCalledTimes(1);

    // The latch expires and retries with the latest context.
    await advance(COMPACTION_RETRY_BASE_MS);
    expect(runCompaction).toHaveBeenCalledTimes(2);

    // Second failure doubles the delay: +5 min is still latched, +10 min retries.
    rendered(context(3));
    await advance(COMPACTION_RETRY_BASE_MS);
    expect(runCompaction).toHaveBeenCalledTimes(2);
    expect(controller.consecutiveFailures()).toBe(2);
    await advance(COMPACTION_RETRY_BASE_MS);
    expect(runCompaction).toHaveBeenCalledTimes(3);

    // Success clears the latch: the next context change runs immediately.
    rendered(context(4));
    await advance(0);
    expect(runCompaction).toHaveBeenCalledTimes(4);
    expect(controller.consecutiveFailures()).toBe(0);
    controller.dispose();
  });

  it('caps the compaction window at the input budget and advances only to its end', async () => {
    vi.useFakeTimers();
    vi.mocked(runCompaction).mockImplementation(async params => ({
      oldCursorMs: params.oldCursorMs,
      newCursorMs: params.newCursorMs,
      summary: 'summary',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }));
    // 25 segments of 1000 est tokens each = 25K, above the 20K+1 cap.
    const bigContext: RenderedContext = Array.from({ length: 25 }, (_, i) => ({
      receivedAtMs: i + 1,
      content: [{ type: 'text', text: 'x'.repeat(2000) }],
    }));
    const rendered = signal(bigContext);
    const controller = makeController(rendered);

    await vi.advanceTimersByTimeAsync(0);
    expect(runCompaction).toHaveBeenCalledTimes(1);
    const params = vi.mocked(runCompaction).mock.calls[0]![0];
    // Forward from oldCursor: 20 segments fit (20000 ≤ 20001), so the window is
    // exactly those and the cursor stops after the 20th instead of jumping to
    // the planned working-window start (26).
    expect(params.newCursorMs).toBe(21);
    expect(params.rcWindow).toHaveLength(20);
    expect(params.rcWindow[0]!.receivedAtMs).toBe(1);
    expect(params.rcWindow.at(-1)!.receivedAtMs + 1).toBe(params.newCursorMs);
    expect(params.rcWindow.length * 1000).toBeLessThanOrEqual(20001);
    controller.dispose();
  });

  it('caps a 3x backlog window at the budget, starting at the old cursor', async () => {
    vi.useFakeTimers();
    vi.mocked(runCompaction).mockImplementation(async params => ({
      oldCursorMs: params.oldCursorMs,
      newCursorMs: params.newCursorMs,
      summary: 'summary',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }));
    // 60 segments of 1000 est tokens each = 60K, about 3× the ~20K cap.
    const backlog: RenderedContext = Array.from({ length: 60 }, (_, i) => ({
      receivedAtMs: i + 1,
      content: [{ type: 'text', text: 'x'.repeat(2000) }],
    }));
    const rendered = signal(backlog);
    const controller = makeController(rendered);

    await vi.advanceTimersByTimeAsync(0);
    expect(runCompaction).toHaveBeenCalledTimes(1);
    const params = vi.mocked(runCompaction).mock.calls[0]![0];
    expect(params.oldCursorMs).toBe(0);
    expect(params.rcWindow[0]!.receivedAtMs).toBe(1);
    expect(params.rcWindow.at(-1)!.receivedAtMs + 1).toBe(params.newCursorMs);
    expect(params.rcWindow.length * 1000).toBeLessThanOrEqual(20001);
    // Only the fitting prefix is summarized; the rest waits for the next round.
    expect(params.newCursorMs).toBeLessThan(61);
    controller.dispose();
  });

  it('includes an oversized first entry so the cursor always advances', async () => {
    vi.useFakeTimers();
    vi.mocked(runCompaction).mockImplementation(async params => ({
      oldCursorMs: params.oldCursorMs,
      newCursorMs: params.newCursorMs,
      summary: 'summary',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }));
    // A single 50K-token segment, far above the ~20K cap.
    const rendered = signal<RenderedContext>([{
      receivedAtMs: 1,
      content: [{ type: 'text', text: 'x'.repeat(100_000) }],
    }]);
    const controller = makeController(rendered);

    await vi.advanceTimersByTimeAsync(0);
    expect(runCompaction).toHaveBeenCalledTimes(1);
    const params = vi.mocked(runCompaction).mock.calls[0]![0];
    expect(params.newCursorMs).toBe(2);
    expect(params.rcWindow).toHaveLength(1);
    controller.dispose();
  });
  describe('trigger anchored on reported usage', () => {
    // 'x' * 2000 = 1000 est tokens of chat content, far below the trigger.
    const smallChat = (): RenderedContext => [
      { receivedAtMs: 1, content: [{ type: 'text', text: 'x'.repeat(2000) }] },
      { receivedAtMs: 5, content: [{ type: 'text', text: 'x'.repeat(2000) }] },
    ];
    const step = (requestedAtMs: number, inputTokens: number, modelName = 'model', cursorMs = 0): TurnResponseV2 => ({
      requestedAtMs,
      entries: [{ kind: 'message', role: 'assistant', parts: [{ kind: 'text', text: 'ok' }], reasoning: undefined }],
      shellToolsExposed: false,
      inputTokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      modelName,
      requestInputTokens: inputTokens,
      contextThroughMs: requestedAtMs,
      compactionCursorMs: cursorMs,
    });
    const compaction = { maxContextEstTokens: 100_000, workingWindowEstTokens: 500 };

    it('compacts when the provider-reported size passes the trigger the char estimate misses', async () => {
      vi.useFakeTimers();
      vi.mocked(runCompaction).mockResolvedValue(meta(2));
      const controller = makeController(signal(smallChat()), { compaction, turnResponses: [step(3, 150_000)] });

      await vi.advanceTimersByTimeAsync(0);
      expect(runCompaction).toHaveBeenCalledTimes(1);
      controller.dispose();
    });

    it('keeps the char estimate when the step was answered by another model', async () => {
      vi.useFakeTimers();
      const controller = makeController(signal(smallChat()), {
        compaction,
        turnResponses: [step(3, 150_000, 'other-model')],
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(runCompaction).not.toHaveBeenCalled();
      controller.dispose();
    });

    it('does not anchor on a step rendered before the latest compaction', async () => {
      vi.useFakeTimers();
      const controller = makeController(signal(smallChat()), {
        compaction,
        // Cursor 0: rendered before the compaction that moved it to 1.
        turnResponses: [step(3, 150_000, 'model', 0)],
        compactionMeta: meta(1),
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(runCompaction).not.toHaveBeenCalled();
      controller.dispose();
    });

    it('does not compact when the floor after the last compaction already passes the trigger', async () => {
      vi.useFakeTimers();
      // The only step since the cursor is the floor and is over the trigger,
      // with ~2000 est tokens of chat against a 1500 working window:
      // compacting could not bring the request back under the trigger.
      const controller = makeController(signal(smallChat()), {
        compaction: { maxContextEstTokens: 100_000, workingWindowEstTokens: 1_500 },
        turnResponses: [step(3, 150_000)],
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(runCompaction).not.toHaveBeenCalled();
      controller.dispose();
    });

    it('compacts with little char-estimated chat when the floor shows room to shrink', async () => {
      vi.useFakeTimers();
      vi.mocked(runCompaction).mockResolvedValue(meta(2));
      // Live 2026-12-14: the char estimate undercounts Gemini, so the chat
      // looked small while the request had grown from 78,817 to 140,667.
      const controller = makeController(signal(smallChat()), {
        compaction: { maxContextEstTokens: 120_000, workingWindowEstTokens: 1_500 },
        turnResponses: [step(2, 78_817), step(3, 140_667)],
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(runCompaction).toHaveBeenCalledTimes(1);
      controller.dispose();
    });

    it('does not compact when the floor sits within a working window of the trigger', async () => {
      vi.useFakeTimers();
      const controller = makeController(signal(smallChat()), {
        compaction: { maxContextEstTokens: 120_000, workingWindowEstTokens: 1_500 },
        turnResponses: [step(2, 119_000), step(3, 125_000)],
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(runCompaction).not.toHaveBeenCalled();
      controller.dispose();
    });
  });
});
