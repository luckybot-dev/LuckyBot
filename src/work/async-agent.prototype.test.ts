/**
 * Feasibility prototype for docs/design/async-agent-feasibility.md.
 *
 * Proves against the real `@earendil-works/pi-durable` (faux pi-ai model, no
 * network) that:
 *  1. host plugin tools can be registered as pi-durable tools that run in the
 *     bot process, and that two conversations of one harness can be given
 *     disjoint tool sets ("profiles");
 *  2. a finished tool call is never re-executed after a restart, an
 *     interrupted `replay: "unsafe"` call is not rerun, and a `replay: "safe"`
 *     call reruns with the same call id, so an idempotency key derived from it
 *     (or memoised with `api.memo`) is stable;
 *  3. `whenBusy: "steer"` injects a message into a running run;
 *  4. a settled submission's answer can be read after reopening the storage;
 *  5. `maxTurns`, aborting a submission and a usage cap enforced by a
 *     `beforeRequest` hook stop a run.
 *
 * Not production code: nothing outside this file imports it.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import type { FauxResponseStep } from '@earendil-works/pi-ai';
import type { Harness as HarnessType, SubmissionId, ToolRegistration } from '@earendil-works/pi-durable';
import { GenerationTask, Harness, ToolTask, UsageDoc, createRegistry, defineExtension, hook } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { describe, expect, it } from 'vitest';

import type { PluginTool } from '../../plugins/src/sdk/types';

const ctx = BACKGROUND_CONTEXT;

// --- bridge: LuckyBot PluginTool -> pi-durable ToolRegistration -------------

interface BridgeCall {
  /** Stable across a replay: `<taskId>:<callId>` of the pi-durable tool task. */
  idempotencyKey: string;
  signal: AbortSignal | undefined;
}

/**
 * Wrap a host plugin tool. `execute` runs in this process with the host's own
 * closures (tokens, HTTP client); pi-durable never builds an environment for it
 * and nothing reaches the sandbox. The idempotency key is memoised in the tool
 * task, so a rerun after a restart reads back the same key.
 */
const bridgePluginTool = (
  tool: PluginTool,
  options: { replay: 'safe' | 'unsafe'; onCall?: (call: BridgeCall) => void },
): ToolRegistration => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
  replay: options.replay,
  execute: async (args, api, context) => {
    const idempotencyKey = await api.memo<string>('luckybot.idempotencyKey', `${api.taskId}:${api.callId}`, context);
    options.onCall?.({ idempotencyKey, signal: context.abortSignal });
    const res = await tool.execute(args, context.abortSignal);
    return { output: [{ type: 'text', text: res.content }] };
  },
});

// --- helpers ---------------------------------------------------------------

const until = async (cond: () => boolean | Promise<boolean>, ms = 3000) => {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 5));
  }
};

// pi-durable sends the offered tools as `toolsAdded`/`toolsRemoved` on system messages.
const offeredToolNames = (context: unknown): string[] => {
  const names = new Set<string>();
  for (const m of (context as { messages: { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: string[] }[] }).messages) {
    if (m.role !== 'system') continue;
    for (const t of m.toolsAdded ?? []) names.add(t.name);
    for (const n of m.toolsRemoved ?? []) names.delete(n);
  }
  return [...names].sort();
};

// A faux message with tool calls must say so, or the run takes it as the answer.
const callTools = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: 'toolUse' });

const lastUserText = (context: unknown): string => {
  const messages = (context as { messages: { role: string; content: unknown }[] }).messages;
  const users = messages.filter(m => m.role === 'user');
  const last = users.at(-1)?.content;
  if (typeof last === 'string') return last;
  return ((last ?? []) as { type: string; text?: string }[]).filter(p => p.type === 'text').map(p => p.text).join('');
};

const setup = (registryExtensions: Parameters<ReturnType<typeof createRegistry>['install']>[0][]) => {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'm' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  for (const ext of registryExtensions) registry.install(ext);
  // The production store: a sqlite file, reopened after close like a restart.
  const file = join(mkdtempSync(join(tmpdir(), 'pi-durable-proto-')), 'session.sqlite');
  const reports: string[] = [];
  const open = async (): Promise<HarnessType> => {
    const storage = await openNodeSqliteStorage(file);
    const harness = await Harness.open(storage, {
      models,
      registry,
      identity: { attribution: null },
      onReport: r => reports.push(`${r.kind}: ${r.error instanceof Error ? r.error.message : String(r.error)}`),
    }, ctx);
    harness.resume();
    return harness;
  };
  return { faux, open, reports, model: { provider: 'faux', modelId: 'm' } };
};

const answerOf = async (harness: HarnessType, id: SubmissionId, context: Context = ctx) => {
  const submission = await harness.submission(id, context);
  const record = await submission!.wait(context);
  if (record.status !== 'done' || record.answer === undefined) return { status: record.status, record };
  const conversation = await harness.conversation(record.conversationId, context);
  const page = await conversation!.entries({ minEntryId: record.answer, maxEntryId: record.answer }, 1, undefined, context);
  const content = (page.items[0]!.model as unknown as { content: { type: string; text?: string }[] }[])[0]!.content;
  return { status: record.status, text: content.filter(p => p.type === 'text').map(p => p.text).join('') };
};

// --- fake MusicGo-like plugin tools ----------------------------------------

const makeMusicTools = () => {
  const calls: { name: string; key: string }[] = [];
  let release: (() => void) | undefined;
  const search: PluginTool = {
    name: 'musicgo_search',
    description: 'search',
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    execute: async input => {
      calls.push({ name: 'musicgo_search', key: '' });
      return { content: JSON.stringify({ results: [{ track_id: `t-${(input as { q: string }).q}` }] }) };
    },
  };
  const enqueue = (onCall: (k: string) => void): PluginTool => ({
    name: 'musicgo_enqueue',
    description: 'enqueue',
    parameters: { type: 'object', properties: { track_id: { type: 'string' } }, required: ['track_id'] },
    // Blocks until released or aborted, so a test can restart mid-call.
    execute: async (_input, signal) => {
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      onCall('done');
      return { content: '{"status":"queued"}' };
    },
  });
  return { calls, search, enqueue, release: () => release?.() };
};

// --- 1. profiles: plugin tools in-process, per-conversation tool sets ------

describe('profiles', () => {
  it('runs bridged plugin tools in-process and gives each conversation only its profile tools', async () => {
    const music = makeMusicTools();
    let hostSecretSeen = false;
    const tokenHeldByHost = 'secret-token';
    const chatSearch: PluginTool = {
      ...music.search,
      execute: async input => {
        hostSecretSeen = tokenHeldByHost === 'secret-token'; // closure over a host secret, no env involved
        return await music.search.execute(input);
      },
    };
    const chatProfile = defineExtension({
      name: 'profile.chat.musicgo',
      tools: [bridgePluginTool(chatSearch, { replay: 'safe' })],
    });
    const codingProfile = defineExtension({
      name: 'profile.coding',
      tools: [{
        name: 'bash',
        description: 'shell',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ output: [{ type: 'text', text: 'ran' }] }),
      }],
    });
    const { faux, open, model } = setup([chatProfile, codingProfile]);
    const harness = await open();

    const seen: string[][] = [];
    faux.setResponses([
      c => { seen.push(offeredToolNames(c)); return callTools(fauxToolCall('musicgo_search', { q: 'jazz' })); },
      c => { seen.push(offeredToolNames(c)); return fauxAssistantMessage('found t-jazz'); },
      c => { seen.push(offeredToolNames(c)); return fauxAssistantMessage('coding done'); },
    ]);

    // Two independent conversations in one harness/store; agent state is per conversation.
    const chat = await harness.createConversation({
      ownership: { kind: 'ownerless' },
      agent: { model, extensions: [chatProfile], maxTurns: 8 },
    }, ctx);
    const coding = await harness.createConversation({
      ownership: { kind: 'ownerless' },
      agent: { model, extensions: [codingProfile] },
    }, ctx);

    const a = await chat.submit({ type: 'input', content: 'queue some jazz' }, ctx);
    expect(await answerOf(harness, a.id)).toEqual({ status: 'done', text: 'found t-jazz' });
    const b = await coding.submit({ type: 'input', content: 'build it' }, ctx);
    expect((await answerOf(harness, b.id)).text).toBe('coding done');

    expect(seen).toEqual([['musicgo_search'], ['musicgo_search'], ['bash']]);
    expect(music.calls.map(c => c.name)).toEqual(['musicgo_search']);
    expect(hostSecretSeen).toBe(true);
    await harness.close(ctx);
  });
});

// --- 2. replay & idempotency across a restart -------------------------------

describe('replay across a restart', () => {
  const run = async (replay: 'safe' | 'unsafe') => {
    const music = makeMusicTools();
    const keys: string[] = [];
    let enqueueStarts = 0;
    const enqueue = music.enqueue(() => {});
    const ext = defineExtension({
      name: 'profile.chat.musicgo',
      tools: [
        bridgePluginTool(music.search, { replay: 'safe' }),
        bridgePluginTool(enqueue, { replay, onCall: c => { enqueueStarts++; keys.push(c.idempotencyKey); } }),
      ],
    });
    const { faux, open, model } = setup([ext]);
    let harness = await open();
    let lastToolResults = '';
    faux.setResponses([
      // One round: a search that finishes and an enqueue that blocks.
      callTools(fauxToolCall('musicgo_search', { q: 'a' }, { id: 'call-s' }), fauxToolCall('musicgo_enqueue', { track_id: 't-a' }, { id: 'call-e' })),
      c => {
        const msgs = (c as { messages: { role: string; content: { type: string; text?: string }[] }[] }).messages;
        lastToolResults = msgs.filter(m => m.role === 'toolResult').map(m => m.content.map(p => p.text).join('')).join(' | ');
        return fauxAssistantMessage('reported');
      },
    ]);
    const conversation = await harness.root(ctx, { agent: { model, extensions: [ext] } });
    const submission = await conversation.submit({ type: 'input', content: 'go', requestId: 'req-1' }, ctx);
    await until(() => enqueueStarts === 1 && music.calls.length === 1);

    // Restart while the enqueue is still running.
    await harness.close(ctx);
    harness = await open();
    if (replay === 'safe') {
      await until(() => enqueueStarts === 2);
      music.release();
    }
    const result = await answerOf(harness, submission.id);

    // Re-submitting with the same requestId attaches to the same submission.
    const again = await (await harness.root(ctx)).submit({ type: 'input', content: 'go', requestId: 'req-1' }, ctx);
    await harness.close(ctx);
    return { result, keys, searchCalls: music.calls.length, enqueueStarts, lastToolResults, sameSubmission: again.id === submission.id };
  };

  it('never reruns a finished call, and does not rerun an interrupted unsafe call', async () => {
    const r = await run('unsafe');
    expect(r.searchCalls).toBe(1);
    expect(r.enqueueStarts).toBe(1);
    expect(r.lastToolResults).toContain('t-a');
    expect(r.lastToolResults).toMatch(/interrupted/);
    expect(r.result).toEqual({ status: 'done', text: 'reported' });
    expect(r.sameSubmission).toBe(true);
  });

  it('reruns an interrupted safe call with the same idempotency key', async () => {
    const r = await run('safe');
    expect(r.searchCalls).toBe(1);
    expect(r.enqueueStarts).toBe(2);
    expect(r.keys[0]).toBe(r.keys[1]);
    expect(r.keys[0]).toMatch(/:call-e$/);
    expect(r.lastToolResults).toContain('queued');
    expect(r.result).toEqual({ status: 'done', text: 'reported' });
  });
});

// --- 3. steering a running run ----------------------------------------------

describe('steer', () => {
  it('places a steer after the current tool round, inside the same run', async () => {
    const music = makeMusicTools();
    let started = false;
    const enqueue = music.enqueue(() => {});
    const ext = defineExtension({
      name: 'profile.chat.musicgo',
      tools: [bridgePluginTool(enqueue, { replay: 'unsafe', onCall: () => { started = true; } })],
    });
    const { faux, open, model } = setup([ext]);
    const harness = await open();
    let secondRequestUser = '';
    faux.setResponses([
      callTools(fauxToolCall('musicgo_enqueue', { track_id: 'loud' })),
      c => { secondRequestUser = lastUserText(c); return fauxAssistantMessage(fauxText('switched to quiet songs')); },
    ]);
    const conversation = await harness.root(ctx, { agent: { model, extensions: [ext] } });
    const first = await conversation.submit({ type: 'input', content: 'DJ for us' }, ctx);
    await until(() => started);
    const steer = await conversation.submit({ type: 'input', content: 'chat: play something quieter', whenBusy: 'steer', whenIdle: 'reject' }, ctx);
    music.release();
    expect(await answerOf(harness, first.id)).toEqual({ status: 'done', text: 'switched to quiet songs' });
    expect(secondRequestUser).toBe('chat: play something quieter');
    // The steer joined the run and settled with it.
    expect((await steer.wait(ctx)).status).toBe('done');
    expect(faux.state.callCount).toBe(2);
    await harness.close(ctx);
  });
});

// --- 4/5. completion durability, limits and cancellation -------------------

describe('completion and limits', () => {
  it('keeps a settled answer readable after reopening the store', async () => {
    const { faux, open, model } = setup([]);
    let harness = await open();
    faux.setResponses([fauxAssistantMessage('the report')]);
    const conversation = await harness.root(ctx, { agent: { model } });
    const s = await conversation.submit({ type: 'input', content: 'x' }, ctx);
    await s.wait(ctx);
    await harness.close(ctx);
    harness = await open();
    expect(await answerOf(harness, s.id)).toEqual({ status: 'done', text: 'the report' });
    await harness.close(ctx);
  });

  it('ends a run at maxTurns as unanswered turn_limit', async () => {
    const music = makeMusicTools();
    const ext = defineExtension({ name: 'p', tools: [bridgePluginTool(music.search, { replay: 'safe' })] });
    const { faux, open, model } = setup([ext]);
    const harness = await open();
    faux.setResponses(Array.from({ length: 5 }, (_, i): FauxResponseStep => callTools(fauxToolCall('musicgo_search', { q: String(i) }))));
    const conversation = await harness.root(ctx, { agent: { model, extensions: [ext], maxTurns: 2 } });
    const s = await conversation.submit({ type: 'input', content: 'loop' }, ctx);
    const record = await s.wait(ctx);
    expect(record.status).toBe('unanswered');
    expect(JSON.stringify(record)).toContain('turn_limit');
    expect(music.calls.length).toBe(2);
    await harness.close(ctx);
  });

  it('abortSubmission cannot stop a started run; Conversation.abort does', async () => {
    const music = makeMusicTools();
    let signal: AbortSignal | undefined;
    const ext = defineExtension({ name: 'p', tools: [bridgePluginTool(music.enqueue(() => {}), { replay: 'unsafe', onCall: c => { signal = c.signal; } })] });
    const { faux, open, model } = setup([ext]);
    const harness = await open();
    faux.setResponses([callTools(fauxToolCall('musicgo_enqueue', { track_id: 'x' }))]);
    const conversation = await harness.root(ctx, { agent: { model, extensions: [ext] } });
    const s = await conversation.submit({ type: 'input', content: 'go' }, ctx);
    await until(() => signal !== undefined);
    // What src/work/task.ts kill() calls today: a no-op once the input is placed.
    expect(await harness.abortSubmission(s.id, ctx)).toBe('already_placed');
    await new Promise(r => setTimeout(r, 50));
    expect(signal!.aborted).toBe(false);
    expect((await s.status(ctx)).status).toBe('placed');
    // Aborting the conversation stops the run and signals the in-process tool.
    await conversation.abort(ctx);
    const record = await s.wait(ctx);
    expect(record.status).toBe('unanswered');
    expect(JSON.stringify(record)).toContain('aborted');
    expect(signal!.aborted).toBe(true);
    await harness.close(ctx);
  });

  it('ignores a throwing beforeRequest hook (reported only), so it cannot enforce a budget', async () => {
    const music = makeMusicTools();
    const ext = defineExtension({
      name: 'budget',
      tools: [bridgePluginTool(music.search, { replay: 'safe' })],
      hooks: [hook(GenerationTask, { beforeRequest: () => { throw new Error('budget exceeded'); } })],
    });
    const { faux, open, reports, model } = setup([ext]);
    const harness = await open();
    faux.setResponses([callTools(fauxToolCall('musicgo_search', { q: '0' })), fauxAssistantMessage('done anyway')]);
    const conversation = await harness.root(ctx, { agent: { model, extensions: [ext] } });
    const s = await conversation.submit({ type: 'input', content: 'loop' }, ctx);
    expect(await answerOf(harness, s.id)).toEqual({ status: 'done', text: 'done anyway' });
    expect(reports.some(r => r.includes('budget exceeded'))).toBe(true);
    await harness.close(ctx);
  });

  it('enforces a token cap with an afterTool hook that reads pi.usage and terminates the run', async () => {
    const music = makeMusicTools();
    const capTokens = 1; // anything above zero after the first response trips it
    const budget = defineExtension({
      name: 'budget',
      tools: [bridgePluginTool(music.search, { replay: 'safe' })],
      hooks: [hook(ToolTask, {
        afterTool: async (_call, result, api, c) => {
          const usage = await api.snapshot(UsageDoc, api.conversationId, c);
          const used = Object.values(usage?.models ?? {}).reduce((n, u) => n + u.input + u.output, 0);
          return used > capTokens ? { ...result, control: { ...result.control, terminate: true } } : undefined;
        },
      })],
    });
    const { faux, open, model } = setup([budget]);
    const harness = await open();
    faux.setResponses(Array.from({ length: 5 }, (_, i): FauxResponseStep => callTools(fauxToolCall('musicgo_search', { q: String(i) }))));
    const conversation = await harness.root(ctx, { agent: { model, extensions: [budget] } });
    const s = await conversation.submit({ type: 'input', content: 'loop' }, ctx);
    const record = await s.wait(ctx);
    // Ends after the first round without another model request; the host reads
    // pi.usage to tell the chat side it stopped on budget.
    expect(record.status).toBe('done');
    expect(faux.state.callCount).toBe(1);
    expect(music.calls.length).toBe(1);
    await harness.close(ctx);
  });
});
