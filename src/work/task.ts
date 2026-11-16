import { Readable } from 'node:stream';

import { signal } from 'alien-signals';

import type { WorkResult, WorkSessions } from './session';
import { truncateSummary } from '../background-task/plugin-tool';
import type { BackgroundTask, BackgroundTaskFactory, TaskContext } from '../background-task/types';
import type { WorkThinkingLevel } from '../config/config';

export const WORK_TASK_TYPE = 'work';

export interface WorkTaskParams {
  chatId: string;
  /** Conversation-scoped dedup key; a re-submit after a restart attaches to the same run. */
  requestId: string;
  task: string;
  modelName: string;
  maxTurns: number;
  thinkingLevel?: WorkThinkingLevel;
}

export interface WorkTaskCheckpoint {
  submissionId: number | null;
}

const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);

/**
 * Background task type for a work job in the chat's Pi Durable conversation.
 *
 * The run itself is durable in the work session's sqlite store and keeps going
 * across a restart (`Harness.resume`); this task only follows it. The
 * checkpoint holds the submission id when it is known. Without one, recovery
 * re-submits with the same `requestId`, which pi-durable deduplicates, so a
 * crash between admission and checkpoint cannot start the job twice.
 */
export const createWorkTaskFactory = (sessions: WorkSessions): BackgroundTaskFactory<WorkTaskParams, WorkTaskCheckpoint> => {
  const follow = (ctx: TaskContext, params: WorkTaskParams, knownSubmissionId: number | null): BackgroundTask => {
    const startedMs = Date.now();
    const _completed = signal(false);
    const _finalSummary = signal<string | undefined>(undefined);
    let submissionId = knownSubmissionId;
    let fullContent: string | undefined;
    let paused = false;

    // First settlement wins: a kill must not be overwritten by a late answer.
    const finish = (summary: string, full?: string) => {
      if (_completed() || paused) return;
      fullContent = full;
      _finalSummary(summary);
      _completed(true);
    };

    const report = (result: WorkResult) => {
      const { summary, truncated } = truncateSummary(result.text);
      finish(result.ok ? summary : `Work job failed: ${summary}`, truncated ? result.text : undefined);
    };

    (async () => {
      if (submissionId === null) {
        submissionId = await sessions.submit(params);
        // Killed while the submission was being admitted: abort it now.
        if (_completed()) {
          await sessions.abort(params.chatId, submissionId);
          return undefined;
        }
      }
      return await sessions.wait(params.chatId, submissionId);
    })().then(result => { if (result) report(result); }, (err: unknown) => {
      // Shutdown closes the sessions under a paused task; that is not a failure.
      if (paused) return;
      ctx.logger.withError(err).warn('Work job failed');
      finish(`Work job failed: ${errorMessage(err)}`);
    });

    return {
      completed: _completed,
      finalSummary: _finalSummary,

      renderLiveSummary() {
        const runningSec = Math.round((Date.now() - startedMs) / 1000);
        return `Work job running for ${runningSec}s: ${params.task.slice(0, 200)}`;
      },

      streamFullOutput() {
        return fullContent === undefined ? null : Readable.from([fullContent]);
      },

      pause(): WorkTaskCheckpoint {
        // The durable run continues on its own after restart; only stop following it.
        paused = true;
        return { submissionId };
      },

      kill(reason) {
        if (submissionId !== null) {
          sessions.abort(params.chatId, submissionId).catch((err: unknown) => {
            ctx.logger.withError(err).warn('Failed to abort work job');
          });
        }
        finish(reason === 'timeout'
          ? 'Work job timed out and was aborted.'
          : 'Work job was cancelled.');
      },

      dispose() {},
    };
  };

  return {
    typeName: WORK_TASK_TYPE,
    start: (ctx, params) => follow(ctx, params, null),
    recover: (ctx, params, checkpoint) => follow(ctx, params, checkpoint?.submissionId ?? null),
  };
};
