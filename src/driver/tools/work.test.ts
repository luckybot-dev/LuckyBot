import { describe, expect, it, vi } from 'vitest';

import { createWorkTool } from './work';

describe('work tool', () => {
  const make = () => {
    const startTask = vi.fn(() => 12);
    const tool = createWorkTool({ startTask, chatId: 'oc_1', modelName: 'm', maxTurns: 30, timeoutMs: 60_000 });
    return { startTask, tool };
  };

  it('starts a background work task and does not require follow-up', async () => {
    const { startTask, tool } = make();
    const result = await tool.execute({ task: 'count lines', intention: 'count' });
    expect(startTask).toHaveBeenCalledWith('work', 'oc_1', expect.objectContaining({
      chatId: 'oc_1', task: 'count lines', modelName: 'm', maxTurns: 30, requestId: expect.any(String),
    }), 'count', 60_000);
    expect(result.requiresFollowUp).toBe(false);
    expect(JSON.parse(result.content as string)).toMatchObject({ background_task_id: 12 });
  });

  it('uses a fresh requestId per call', async () => {
    const { startTask, tool } = make();
    await tool.execute({ task: 'a' });
    await tool.execute({ task: 'b' });
    const ids = startTask.mock.calls.map(call => (call as unknown[])[2] as { requestId: string });
    expect(ids[0]!.requestId).not.toBe(ids[1]!.requestId);
  });

  it('rejects an empty task without starting anything', async () => {
    const { startTask, tool } = make();
    const result = await tool.execute({ task: '  ' });
    expect(startTask).not.toHaveBeenCalled();
    expect(result.content).toMatch(/non-empty/);
  });
});
