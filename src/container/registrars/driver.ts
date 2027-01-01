import { createBackgroundTaskManager } from '../../background-task/manager';
import { createPluginToolTasks } from '../../background-task/plugin-tool';
import { shellTaskFactory } from '../../background-task/shell';
import { resolveChatConfig, resolveModel } from '../../config/config';
import {
  loadCompaction,
  loadEventsByMessageIds,
  loadLastProbeTime,
  loadLastTurnResponse,
  loadMessageIds,
  loadTurnResponses,
  persistCompaction,
  persistEvent,
  persistProbeResponse,
  persistTurnResponse,
} from '../../db';
import { createDriver } from '../../driver';
import { createDriverInputBus } from '../../driver/input-bus';
import { renderOldMessagesXml } from '../../driver/read-old-messages';
import { createEventSink } from '../../event-sink';
import { createMessageIdResolver, messageAlias } from '../../rendering';
import { createWorkSessions } from '../../work/session';
import { createWorkTaskFactory } from '../../work/task';
import type { Registrar } from '../registrar';
import { TOKENS } from '../tokens';

export const registerDriver = ({ get, register }: Registrar): void => {
  register(TOKENS.DRIVER_INPUT_BUS, createDriverInputBus);

  register(TOKENS.EVENT_SINK, () => {
    const db = get(TOKENS.DB);
    const pipeline = get(TOKENS.PIPELINE);
    return createEventSink({
      configuredChatIds: get(TOKENS.CONFIGURED_CHAT_IDS),
      persistEvent: event => persistEvent(db, event),
      hydrateAltText: get(TOKENS.MEDIA_RUNTIME).hydrateAltText,
      pushPipelineEvent: (chatId, event) => pipeline.pushEvent(chatId, event),
      handleDriverEvent: get(TOKENS.DRIVER_INPUT_BUS).handleEvent,
    });
  });

  register(TOKENS.PLUGIN_TOOL_TASKS, createPluginToolTasks);
  // Lazy per chat: a harness and its sqlite store open on the first job only.
  register(TOKENS.WORK_SESSIONS, () => {
    const config = get(TOKENS.CONFIG);
    const runtime = get(TOKENS.RUNTIME_CONFIG);
    const models = Object.fromEntries(Object.keys(config.models).map(name => [name, resolveModel(config, name)]));
    return createWorkSessions({
      dir: config.work.dir,
      sandboxRoot: config.work.sandboxRoot,
      contextWindow: config.work.contextWindow,
      maxTokens: config.work.maxTokens,
      runtime: {
        shell: runtime.shell,
        readFile: runtime.readFile,
        writeFile: runtime.writeFile,
        readFileSizeLimit: runtime.readFileSizeLimit,
      },
      models,
      logger: get(TOKENS.LOGGER).withContext('work'),
    });
  });

  register(TOKENS.BACKGROUND_TASK_MANAGER, () => {
    const db = get(TOKENS.DB);
    const pipeline = get(TOKENS.PIPELINE);
    const backgroundConfig = get(TOKENS.BACKGROUND_TASKS_CONFIG);
    const manager = createBackgroundTaskManager({
      db,
      persistEvent: event => persistEvent(db, event),
      pushPipelineEvent: (chatId, event) =>
        get(TOKENS.CONFIGURED_CHAT_IDS).has(chatId) ? pipeline.pushEvent(chatId, event) : [],
      handleDriverEvent: get(TOKENS.DRIVER_INPUT_BUS).handleEvent,
      taskOutputDir: backgroundConfig.outputDir,
      retentionCount: backgroundConfig.retentionCount,
      logger: get(TOKENS.LOGGER),
    });
    manager.registerFactory(shellTaskFactory);
    manager.registerFactory(get(TOKENS.PLUGIN_TOOL_TASKS).factory);
    manager.registerFactory(createWorkTaskFactory(get(TOKENS.WORK_SESSIONS)));
    return manager;
  });

  register(TOKENS.DRIVER, () => {
    const config = get(TOKENS.CONFIG);
    const db = get(TOKENS.DB);
    const pipeline = get(TOKENS.PIPELINE);
    const backgroundTasks = get(TOKENS.BACKGROUND_TASK_MANAGER);
    const platform = get(TOKENS.DRIVER_PLATFORM);
    return createDriver({
      chatIds: get(TOKENS.CHAT_IDS),
      resolveChatConfig: id => resolveChatConfig(config, id),
      isMaintainer: get(TOKENS.IS_MAINTAINER),
      watchdog: config.watchdog,
    }, {
      ...platform,
      loadTurnResponses: (chatId, afterMs) => loadTurnResponses(db, chatId, afterMs),
      loadLastTurnResponse: chatId => loadLastTurnResponse(db, chatId),
      persistTurnResponse: (chatId, response) => persistTurnResponse(db, chatId, response),
      persistProbeResponse: (chatId, response) => persistProbeResponse(db, chatId, response),
      loadCompaction: chatId => loadCompaction(db, chatId),
      loadLastProbeTime: chatId => loadLastProbeTime(db, chatId),
      persistCompaction: (chatId, meta) => persistCompaction(db, chatId, meta),
      setCompactCursor: (chatId, cursorMs) => {
        const context = pipeline.setCompactCursor(chatId, cursorMs);
        if (!context) throw new Error(`Cannot compact non-resident chat ${chatId}`);
        return context;
      },
      getChatTitle: chatId => {
        const context = pipeline.getIC(chatId);
        if (!context) throw new Error(`Missing Pipeline context for chat ${chatId}`);
        return context.chatTitle;
      },
      runtimeConfig: get(TOKENS.RUNTIME_CONFIG),
      readOldMessages: (chatId, messageIds) =>
        renderOldMessagesXml(chatId, loadEventsByMessageIds(db, chatId, messageIds), pipeline.getRenderParams(chatId)),
      getSystemPromptHints: chatId => get(TOKENS.PLUGIN_HOST).getSystemPromptHints(chatId),
      getPluginTools: chatId => get(TOKENS.PLUGIN_HOST).getTools(chatId),
      getActiveScenes: chatId => get(TOKENS.PLUGIN_HOST).getActiveScenes(chatId),
      // Tool inputs may carry a rendered alias instead of the canonical id.
      // Aliases resolve through the live context first; a miss falls back to a
      // narrow message-id scan of persisted history, so reading or reacting to
      // a message the context no longer holds keeps working. Non-aliases and
      // platforms without aliasing (Telegram) never scan anything.
      resolveMessageId: createMessageIdResolver({
        aliasingEnabled: chatId => pipeline.getRenderParams(chatId).aliasMessageIds === true,
        context: chatId => pipeline.getIC(chatId),
        persistedMessageIds: chatId => loadMessageIds(db, chatId),
      }),
      // Tool results echo the id the chatlog shows, so the model stays consistent.
      formatMessageId: (chatId, messageId) =>
        pipeline.getRenderParams(chatId).aliasMessageIds === true
          ? messageAlias(chatId, messageId)
          : messageId,
      resolveModel: name => resolveModel(config, name),
      memory: get(TOKENS.MEMORY_DEPS),
      backgroundTask: {
        startTask: (typeName, sessionId, params, intention, timeoutMs) =>
          backgroundTasks.startTask(typeName, sessionId, params, intention, timeoutMs),
        killTask: taskId => backgroundTasks.killTask(taskId, 'tool_call'),
        getActiveTasks: sessionId => backgroundTasks.getActiveTasks(sessionId),
        readTaskOutput: (taskId, offset, limit) => backgroundTasks.readTaskOutput(taskId, offset, limit),
      },
      logger: get(TOKENS.LOGGER),
    });
  });
};
