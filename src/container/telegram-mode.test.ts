import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';

const td = vi.hoisted(() => {
  const client = {
    on: vi.fn<(type: string, handle: (update: unknown) => void) => void>(),
    loginAsBot: vi.fn(),
    invoke: vi.fn(async () => ({ id: 123, first_name: 'Bot' })),
    close: vi.fn(),
  };
  return { client, configure: vi.fn(), createClient: vi.fn(() => client) };
});
vi.mock('tdl', () => td);
vi.mock('../../plugins/src/adapters/telegram/tdjson', () => ({ resolveTdjson: () => 'synthetic' }));
vi.mock('../../plugins/src/adapters/feishu/sdk', () => ({
  createFeishuSdk: () => { throw new Error('Unexpected Feishu client'); },
}));

const chat = '-100123';
const directory = mkdtempSync(join(tmpdir(), 'telegram-mode-'));
const configPath = join(directory, 'config.yaml');
writeFileSync(configPath, stringify({
  platform: 'telegram',
  telegram: { apiId: 1, apiHash: 'fake', botToken: '123:fake', botDataDir: join(directory, 'bot') },
  models: { primary: { apiBaseUrl: 'https://example.test', apiKey: 'test', model: 'test' } },
  database: { path: join(directory, 'test.db') },
  runtime: { writeFile: ['cat'], readFile: ['cat'] },
  backgroundTasks: { outputDir: join(directory, 'tasks') },
  chats: { default: { tools: {}, sendTypingAction: false }, [chat]: {} },
}));
vi.stubEnv('CONFIG_PATH', configPath);
vi.stubEnv('CONTACTS_PATH', join(directory, 'contacts.json'));

const { buildContainer } = await import('./index');
const { TOKENS } = await import('./tokens');
const { loadEvents } = await import('../db');

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it('selects Telegram lazily and publishes only configured chats through Core', async () => {
  const container = buildContainer();
  try {
    expect(td.configure).not.toHaveBeenCalled();
    const identity = container.get(TOKENS.PLATFORM_IDENTITY);
    await identity.prepare();
    expect(identity.botUserId()).toBe('123');
    const platform = container.get(TOKENS.DRIVER_PLATFORM);
    expect(platform.name).toBe('telegram');
    expect(platform.openAttachment).toBeUndefined();
    const runtime = container.get(TOKENS.PLATFORM_RUNTIME);
    const bus = container.get(TOKENS.DRIVER_INPUT_BUS);
    const handleEvent = vi.fn();
    bus.attach({ handleEvent, handleTyping: vi.fn() });
    bus.activate();
    runtime.startIngress();
    await runtime.start();
    expect(td.createClient).toHaveBeenCalledTimes(1);
    const receive = td.client.on.mock.calls.find(([name]) => name === 'update')![1];
    receive({ _: 'updateUser', user: { id: 42, first_name: 'Alice', is_premium: false, type: { _: 'userTypeRegular' } } });
    for (const chatId of [chat, '-100456']) {
      receive({
        _: 'updateNewMessage', message: {
          _: 'message', id: 7 * 1048576, chat_id: Number(chatId), date: 1760000000, edit_date: 0,
          sender_id: { _: 'messageSenderUser', user_id: 42 },
          content: { _: 'messageText', text: { text: 'hello', entities: [] } },
        },
      });
    }
    await vi.waitFor(() => {
      for (const id of [chat, '-100456'])
        expect(loadEvents(container.get(TOKENS.DB), id)).toMatchObject([
          { type: 'message', chatId: id, messageId: '7', sender: { id: '42' } },
        ]);
    });
    expect(handleEvent).toHaveBeenCalledTimes(1);
    expect(handleEvent.mock.calls[0]![0]).toBe(chat);
    expect(platform.messageExists(chat, '7')).toBe(true);
    expect(platform.messageExists(chat, 'om_7')).toBe(false);
    await expect(platform.banSpammer!(chat, '7')).resolves.toEqual({ status: 'rejected', reason: 'disabled_chat' });
    expect(td.client.invoke).toHaveBeenCalledTimes(1);
    await runtime.runPostStartup();
    await runtime.stop();
    expect(td.client.close).toHaveBeenCalledTimes(1);
  } finally {
    container.get(TOKENS.DB).$client.close();
    await container.dispose();
  }
});
