import { randomUUID } from 'node:crypto';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';
import type { WorkThinkingLevel } from '../../config/config';
import { WORK_TASK_TYPE } from '../../work/task';
import type { WorkTaskParams } from '../../work/task';

export const createWorkTool = (deps: {
  startTask: (typeName: string, sessionId: string, params: unknown, intention: string | undefined, timeoutMs: number) => number;
  chatId: string;
  modelName: string;
  maxTurns: number;
  timeoutMs: number;
  thinkingLevel?: WorkThinkingLevel;
}): CahciuaTool => createTool({
  name: 'work',
  description:
    'Hand a job that needs real work (running code, processing files, multi-step investigation) to your work mode: '
    + 'a long-lived working session of yours with a persistent per-group workspace (skills/ and notes/ kept in git). '
    + 'It runs in the background and returns at once; you are woken with its report when it finishes. '
    + 'Write the task self-contained: the work session does not see the chat, only what you put here.',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'What to do, with every detail from the chat the job needs, and what the report should contain.' },
      intention: { type: 'string', description: 'Brief label shown in the background task status.' },
    },
    required: ['task'],
  },
  execute: async input => {
    const { task, intention } = input as { task: string; intention?: string };
    if (typeof task !== 'string' || task.trim() === '')
      return { content: JSON.stringify({ error: '`task` must be a non-empty string.' }), requiresFollowUp: true };
    const params: WorkTaskParams = {
      chatId: deps.chatId,
      requestId: randomUUID(),
      task,
      modelName: deps.modelName,
      maxTurns: deps.maxTurns,
      ...(deps.thinkingLevel ? { thinkingLevel: deps.thinkingLevel } : {}),
    };
    const taskId = deps.startTask(WORK_TASK_TYPE, deps.chatId, params, intention, deps.timeoutMs);
    return {
      content: JSON.stringify({
        background_task_id: taskId,
        message: `Work job started (id: ${taskId}). You will be woken with its report when it finishes; you may end the turn now.`,
      }),
      requiresFollowUp: false,
    };
  },
});
