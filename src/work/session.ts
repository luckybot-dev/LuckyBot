import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { SubmissionId } from '@earendil-works/pi-durable';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import type { Logger } from '@guiiai/logg';

import { createWorkModels } from './model-provider';
import { buildQueryScript, createSandboxEnv, parseQueryOutput, shellQuote } from './sandbox-env';
import { SKILL_SCAN_SCRIPT, parseSkillScan, renderSkillIndex } from './skills';
import type { WorkThinkingLevel } from '../config/config';
import type { LlmEndpoint } from '../llm/types';

const execFileAsync = promisify(execFile);

const CHAT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface WorkSessionsOptions {
  /** Host directory holding one `<chatId>/session.sqlite` per chat. */
  dir: string;
  /** Sandbox directory under which each chat gets its git workspace. */
  sandboxRoot: string;
  contextWindow: number;
  maxTokens: number;
  runtime: {
    shell: readonly string[];
    readFile: readonly string[];
    writeFile: readonly string[];
    readFileSizeLimit: number;
  };
  models: Readonly<Record<string, LlmEndpoint>>;
  logger: Logger;
}

export interface WorkJob {
  chatId: string;
  /** Deduplication key: re-submitting it after a restart attaches to the same run. */
  requestId: string;
  task: string;
  modelName: string;
  maxTurns: number;
  /** Unset clears a level stored by an earlier job, back to pi-durable's `off`. */
  thinkingLevel?: WorkThinkingLevel;
}

export interface WorkResult {
  ok: boolean;
  text: string;
}

export interface WorkSessions {
  /** Durably admit the job; returns the submission id to checkpoint. */
  submit(job: WorkJob): Promise<number>;
  /** Wait for an admitted job, also one admitted before a restart. */
  wait(chatId: string, submissionId: number): Promise<WorkResult>;
  abort(chatId: string, submissionId: number): Promise<void>;
  close(): Promise<void>;
}

export const WORK_INSTRUCTIONS = `You are the work mode of a group-chat bot. The chat side of you handed you one job; the people in the chat never see this conversation, only what the chat side later says.

Your current directory is a persistent git workspace that belongs to this group and survives between jobs:
- skills/: Agent Skills (format below), written by you for earlier jobs or installed by the maintainers. A job's input starts with an <available_skills> index of their names and descriptions. When one fits the job, read its SKILL.md first and follow it; read its other files only when SKILL.md points you to them.
- notes/: findings, inputs and outputs of jobs. Results and data of a job belong here, never inside a skill.
- .tmp/: scratch space, not committed.

Agent Skills format (https://agentskills.io/specification). A skill is a directory skills/<name>/ with:
- SKILL.md: YAML frontmatter, then Markdown instructions (steps, an input/output example, edge cases; under 500 lines). The frontmatter has \`name\` (1-64 chars, lowercase letters, digits and single hyphens, not starting or ending with a hyphen, equal to the directory name) and \`description\` (1-1024 chars: what the skill does and when to use it, with keywords a later job would match on). Optional: \`license\`, \`compatibility\` (environment requirements), \`metadata\` (string map).
- Optional scripts/ (self-contained executable code with helpful errors), references/ (extra docs read on demand), assets/ (templates, static data). Refer to them from SKILL.md by relative path, one level deep.
A skill is reusable experience, not storage: only SKILL.md, scripts/, references/, assets/ and a license file belong in it, and its steps must save job inputs, results and run logs under notes/. Write a skill when a job produced a procedure a later job could reuse; improve an existing skill instead of adding a near-duplicate. A skill must work for the next job without this conversation.
When the input lists a problem in a skill directory you use, fix all of it in this job: \`git mv\` the directory to its \`name\`, move files as the problem says, and update the paths in SKILL.md and scripts to match. For a skill you did not write, change only its layout and those paths, never its instructions or code. A problem is fixed only when the next job's list no longer shows it, so check the result yourself before committing.

Work in small verified steps. Commands run in a sandbox with limited memory and CPU and no secrets; keep processes short and never start daemons. Commit what you add or change with git (a short message saying what changed).

Your final answer goes back to the chat side as a report: what you did, the result, where it is saved, and anything left unfinished. Be concise; the chat side will decide what to tell the group.`;

type Session = {
  harness: Harness;
  cwd: string;
};

/** Text parts of the answer entry's model messages. */
const answerText = (entry: { model?: readonly unknown[] } | undefined): string => {
  const parts: string[] = [];
  for (const message of entry?.model ?? []) {
    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') { parts.push(content); continue; }
    if (!Array.isArray(content)) continue;
    for (const part of content as { type?: string; text?: string }[])
      if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('\n').trim();
};

/**
 * One long-lived Pi Durable work conversation per chat.
 *
 * The harness, its sqlite store and the model keys stay in the bot process;
 * only command execution and file access go through the sandbox runtime argv.
 */
export const createWorkSessions = (options: WorkSessionsOptions): WorkSessions => {
  const { models, refFor } = createWorkModels(options.models, {
    contextWindow: options.contextWindow,
    maxTokens: options.maxTokens,
  });
  const sessions = new Map<string, Promise<Session>>();
  let closed = false;

  const bootstrapWorkspace = async (cwd: string) => {
    const script = [
      `mkdir -p ${shellQuote(cwd)}/skills ${shellQuote(cwd)}/notes ${shellQuote(cwd)}/.tmp`,
      `cd ${shellQuote(cwd)}`,
      'if [ ! -d .git ]; then git init -q && git config user.name LuckyBot && git config user.email luckybot@localhost; fi',
      'touch skills/.keep notes/.keep',
      'grep -qx ".tmp/" .gitignore 2>/dev/null || echo ".tmp/" >> .gitignore',
    ].join(' && ');
    const [cmd, ...args] = options.runtime.shell;
    await execFileAsync(cmd!, [...args, script], { timeout: 30_000 });
  };

  // Discovery step of Agent Skills: frontmatter of every skills/*/SKILL.md,
  // framed so PTY noise in the sandbox shell cannot corrupt it.
  const scanSkills = async (cwd: string) => {
    const [cmd, ...args] = options.runtime.shell;
    const { stdout } = await execFileAsync(cmd!, [...args, buildQueryScript(`cd ${shellQuote(cwd)} && ${SKILL_SCAN_SCRIPT}`)], {
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = parseQueryOutput(stdout);
    if (parsed?.code !== 0) throw new Error(`Skill scan failed in ${cwd}`);
    return parseSkillScan(parsed.payload.toString('utf8'));
  };

  const open = async (chatId: string): Promise<Session> => {
    if (!CHAT_ID_RE.test(chatId)) throw new Error(`Invalid chat id for work session: ${chatId}`);
    const cwd = `${options.sandboxRoot}/${chatId}`;
    await bootstrapWorkspace(cwd);
    const dir = join(options.dir, chatId);
    await mkdir(dir, { recursive: true });
    const storage = await openNodeSqliteStorage(join(dir, 'session.sqlite'));
    const registry = createRegistry();
    registry.install(CodingTools);
    const logger = options.logger.withFields({ chatId });
    const harness = await Harness.open(storage, {
      models,
      identity: { attribution: null },
      registry,
      env: target => createSandboxEnv({
        id: `work-${chatId}`,
        cwd: target.cwd ?? cwd,
        tmpDir: `${cwd}/.tmp`,
        shell: options.runtime.shell,
        readFile: options.runtime.readFile,
        writeFile: options.runtime.writeFile,
        readFileSizeLimit: options.runtime.readFileSizeLimit,
      }),
      onReport: report => logger.withError(report.error).warn('Work session report'),
    }, BACKGROUND_CONTEXT);
    // Restart recovery: runs interrupted by a shutdown continue from their last durable step.
    harness.resume();
    return { harness, cwd };
  };

  const get = (chatId: string): Promise<Session> => {
    if (closed) return Promise.reject(new Error('Work sessions are closed'));
    let session = sessions.get(chatId);
    if (!session) {
      session = open(chatId);
      sessions.set(chatId, session);
      session.catch(() => sessions.delete(chatId));
    }
    return session;
  };

  const submit = async (job: WorkJob): Promise<number> => {
    const { harness, cwd } = await get(job.chatId);
    const ctx = BACKGROUND_CONTEXT;
    const agent = {
      model: refFor(job.modelName),
      instructions: WORK_INSTRUCTIONS,
      cwd,
      maxTurns: job.maxTurns,
    };
    // `root` applies `agent` only when it creates the conversation; configure
    // every time so model, maxTurns or thinkingLevel changes in config.yaml
    // take effect (`null` clears a stored level back to pi-durable's `off`).
    const conversation = await harness.root(ctx, { agent });
    await conversation.configure({ ...agent, thinkingLevel: job.thinkingLevel ?? null }, ctx);
    const index = renderSkillIndex(await scanSkills(cwd));
    const submission = await conversation.submit({
      requestId: job.requestId,
      type: 'input',
      content: index ? `${index}\n\n${job.task}` : job.task,
      whenBusy: 'followUp',
    }, ctx);
    return submission.id;
  };

  const wait = async (chatId: string, submissionId: number): Promise<WorkResult> => {
    const { harness } = await get(chatId);
    const ctx = BACKGROUND_CONTEXT;
    const submission = await harness.submission(submissionId as SubmissionId, ctx);
    if (!submission) return { ok: false, text: `Work job ${submissionId} is unknown to the work session.` };
    const record = await submission.wait(ctx);
    if (record.status !== 'done' || record.answer === undefined)
      return { ok: false, text: `Work job ended without an answer: ${record.status === 'unanswered' ? record.reason : record.status}` };
    const conversation = await harness.conversation(record.conversationId, ctx);
    const page = await conversation?.entries({ minEntryId: record.answer, maxEntryId: record.answer }, 1, undefined, ctx);
    const text = answerText(page?.items[0]);
    return { ok: true, text: text || '(the work run finished without a text answer)' };
  };

  const abort = async (chatId: string, submissionId: number) => {
    const session = sessions.get(chatId);
    if (!session) return;
    const { harness } = await session;
    await harness.abortSubmission(submissionId as SubmissionId, BACKGROUND_CONTEXT);
  };

  const close = async () => {
    closed = true;
    const all = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(all.map(async s => await (await s).harness.close(BACKGROUND_CONTEXT)));
  };

  return { submit, wait, abort, close };
};
