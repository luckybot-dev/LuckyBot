import type { Logger } from '@guiiai/logg';

import type { PlatformAdapter } from '../../plugins/src/sdk/adapter';
import type { createBackgroundTaskManager } from '../background-task/manager';
import type { PluginToolTasks } from '../background-task/plugin-tool';
import type { BackgroundTasksConfig, Config, RuntimeConfig } from '../config/config';
import type { DB } from '../db/client';
import type { createDriver, DriverPlatform } from '../driver';
import type { DriverInputBus } from '../driver/input-bus';
import type { EventSink } from '../event-sink';
import type { CustomEmojiMedia } from '../media/custom-emoji-to-text';
import type { MediaRuntime } from '../media/runtime';
import type { MemoryDeps } from '../memory/deps';
import type { MemoryBackend } from '../memory/types';
import type { createPipeline } from '../pipeline';
import type { PluginHost } from '../plugins/host';
import type { PlatformIdentity, PlatformRuntime } from '../startup/platform';
import type { WorkSessions } from '../work/session';

declare const tokenType: unique symbol;

export interface Token<T> {
  readonly symbol: symbol;
  readonly [tokenType]?: (_: T) => T;
}

const token = <T>(name: string): Token<T> => ({ symbol: Symbol(name) });

export const TOKENS = {
  LOGGER: token<Logger>('Logger'),
  CONFIG: token<Config>('Config'),
  RUNTIME_CONFIG: token<RuntimeConfig>('RuntimeConfig'),
  BACKGROUND_TASKS_CONFIG: token<BackgroundTasksConfig>('BackgroundTasksConfig'),
  CHAT_IDS: token<string[]>('ChatIds'),
  CONFIGURED_CHAT_IDS: token<ReadonlySet<string>>('ConfiguredChatIds'),
  MAINTAINERS: token<ReadonlySet<string>>('Maintainers'),
  IS_MAINTAINER: token<(userId: string) => boolean>('IsMaintainer'),
  DB: token<DB>('Database'),
  MEDIA_RUNTIME: token<MediaRuntime>('MediaRuntime'),
  PIPELINE: token<ReturnType<typeof createPipeline>>('Pipeline'),
  MEMORY_BACKEND: token<MemoryBackend>('MemoryBackend'),
  MEMORY_DEPS: token<MemoryDeps>('MemoryDeps'),
  DRIVER_INPUT_BUS: token<DriverInputBus>('DriverInputBus'),
  EVENT_SINK: token<EventSink>('EventSink'),
  PLUGIN_TOOL_TASKS: token<PluginToolTasks>('PluginToolTasks'),
  WORK_SESSIONS: token<WorkSessions>('WorkSessions'),
  BACKGROUND_TASK_MANAGER: token<ReturnType<typeof createBackgroundTaskManager>>('BackgroundTaskManager'),
  DRIVER: token<ReturnType<typeof createDriver>>('Driver'),
  PLUGIN_HOST: token<PluginHost>('PluginHost'),
  FEISHU_ADAPTER: token<PlatformAdapter>('FeishuAdapter'),
  TELEGRAM_ADAPTER: token<PlatformAdapter & {
    getCustomEmojiInfo(ids: string[]): Promise<CustomEmojiMedia[]>;
  }>('TelegramAdapter'),
  // Resolve to the implementation selected by `config.platform`.
  PLATFORM_IDENTITY: token<PlatformIdentity>('PlatformIdentity'),
  PLATFORM_RUNTIME: token<PlatformRuntime>('PlatformRuntime'),
  DRIVER_PLATFORM: token<DriverPlatform>('DriverPlatform'),
} as const;
