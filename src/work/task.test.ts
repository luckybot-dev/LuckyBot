import { describe, expect, it, vi } from 'vitest';

import type { WorkSessions } from './session';
import { createWorkTaskFactory } from './task';
import type { WorkTaskParams } from './task';

const params: WorkTaskParams = { chatId: 'oc_1', requestId: 'r1', task: 'do it', modelName: 'm', maxTurns: 5 };

const logger = { withError: () => ({ warn: () => {} }) } as never;
const ctx = { id: 1, logger };

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
};

const fakeSessions = (overrides: Partial<WorkSessions> = {}): WorkSessions => ({
  submit: vi.fn(async () => 7),
  wait: vi.fn(async () => ({ ok: true, text: 'done: 42' })),
  abort: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  ...overrides,
});

const settle = () => new Promise(r => setTimeout(r, 0));

describe('work task factory', () => {
  it('submits, waits and reports the answer', async () => {
    const sessions = fakeSessions();
    const task = createWorkTaskFactory(sessions).start(ctx, params);
    await settle();
    expect(sessions.submit).toHaveBeenCalledWith(params);
    expect(sessions.wait).toHaveBeenCalledWith('oc_1', 7);
    expect(task.completed()).toBe(true);
    expect(task.finalSummary()).toBe('done: 42');
    expect(task.streamFullOutput()).toBeNull();
  });

  it('truncates a long report and keeps the full text', async () => {
    const text = 'x'.repeat(5000);
    const task = createWorkTaskFactory(fakeSessions({ wait: async () => ({ ok: true, text }) })).start(ctx, params);
    await settle();
    expect(task.finalSummary()).toMatch(/1000 characters truncated/);
    expect(task.streamFullOutput()).not.toBeNull();
  });

  it('prefixes failed runs', async () => {
    const task = createWorkTaskFactory(fakeSessions({ wait: async () => ({ ok: false, text: 'max turns' }) })).start(ctx, params);
    await settle();
    expect(task.finalSummary()).toBe('Work job failed: max turns');
  });

  it('checkpoints the submission id and recovers by waiting on it', async () => {
    const pending = deferred<{ ok: boolean; text: string }>();
    const sessions = fakeSessions({ wait: vi.fn(() => pending.promise) });
    const task = createWorkTaskFactory(sessions).start(ctx, params);
    await settle();
    expect(task.pause()).toEqual({ submissionId: 7 });
    pending.resolve({ ok: true, text: 'late' });
    await settle();
    expect(task.completed()).toBe(false);

    const recovered = fakeSessions();
    const again = createWorkTaskFactory(recovered).recover(ctx, params, { submissionId: 7 });
    await settle();
    expect(recovered.submit).not.toHaveBeenCalled();
    expect(recovered.wait).toHaveBeenCalledWith('oc_1', 7);
    expect(again.finalSummary()).toBe('done: 42');
  });

  it('re-submits with the same requestId when no submission id was checkpointed', async () => {
    const sessions = fakeSessions();
    createWorkTaskFactory(sessions).recover(ctx, params, null);
    await settle();
    expect(sessions.submit).toHaveBeenCalledWith(params);
  });

  it('aborts the submission on kill and ignores the late answer', async () => {
    const pending = deferred<{ ok: boolean; text: string }>();
    const sessions = fakeSessions({ wait: vi.fn(() => pending.promise) });
    const task = createWorkTaskFactory(sessions).start(ctx, params);
    await settle();
    task.kill('timeout');
    expect(sessions.abort).toHaveBeenCalledWith('oc_1', 7);
    expect(task.finalSummary()).toBe('Work job timed out and was aborted.');
    pending.resolve({ ok: true, text: 'late' });
    await settle();
    expect(task.finalSummary()).toBe('Work job timed out and was aborted.');
  });

  it('aborts a submission admitted after the kill', async () => {
    const admitted = deferred<number>();
    const sessions = fakeSessions({ submit: vi.fn(() => admitted.promise) });
    const task = createWorkTaskFactory(sessions).start(ctx, params);
    task.kill('tool_call');
    admitted.resolve(9);
    await settle();
    expect(sessions.abort).toHaveBeenCalledWith('oc_1', 9);
    expect(sessions.wait).not.toHaveBeenCalled();
    expect(task.finalSummary()).toBe('Work job was cancelled.');
  });
});
