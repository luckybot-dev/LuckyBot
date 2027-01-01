import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { afterAll, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';

// Feishu mode must never configure or start TDLib.
const tdl = vi.hoisted(() => ({
  configure: vi.fn(() => {
    throw new Error('TDLib must not be configured in Feishu mode');
  }),
  createClient: vi.fn(() => {
    throw new Error('TDLib must not be started in Feishu mode');
  }),
}));
vi.mock('tdl', () => tdl);

// Offline stand-in for the SDK wrapper: no network, no real credentials.
const sdk = vi.hoisted(() => {
  const state: { handlers?: { onMessageRecalled: (data: unknown) => Promise<void>; onMessageReceive: (data: unknown) => Promise<void> } } = {};
  const fake = {
    api: {
      getBotInfo: async () => ({ openId: 'ou_synthetic_bot', name: 'LarkBot' }),
      getUserName: async () => 'Alice',
      sendPost: async () => ({ messageId: 'om_sent', createTimeMs: 1 }),
      createReaction: async () => ({ reactionId: 'r1' }),
      deleteReaction: async () => {},
      openMessageResource: vi.fn(async () => ({ getReadableStream: () => Readable.from([Buffer.from('synthetic')]) })),
      getMessageResource: vi.fn(async () => Buffer.from('synthetic-bytes')),
    },
    start: async (handlers: { onMessageRecalled: (data: unknown) => Promise<void>; onMessageReceive: (data: unknown) => Promise<void> }) => {
      state.handlers = handlers;
    },
    stop: () => {},
  };
  return { state, fake, createFeishuSdk: vi.fn((_credentials: unknown, _logger: unknown) => fake) };
});
vi.mock('../../plugins/src/adapters/feishu/sdk', () => ({ createFeishuSdk: sdk.createFeishuSdk }));

const CHAT = 'oc_synthetic_group';
const directory = mkdtempSync(join(tmpdir(), 'feishu-mode-'));
const configPath = join(directory, 'config.yaml');
writeFileSync(configPath, stringify({
  platform: 'feishu',
  feishu: { appId: 'cli_0123456789abcdef', appSecret: 'synthetic-secret' },
  models: { primary: { apiBaseUrl: 'https://example.test', apiKey: 'test', model: 'test' } },
  database: { path: join(directory, 'test.db') },
  runtime: { writeFile: ['cat'], readFile: ['cat'] },
  backgroundTasks: { outputDir: join(directory, 'tasks') },
  maintainers: ['ou_synthetic_alice'],
  plugins: { video: { enabled: true, apiKey: 'test', sources: { youtube: false, bilibili: false, attachments: true } } },
  chats: {
    default: { tools: {}, sendTypingAction: false, plugins: { video: { enabled: true, attachmentUploads: ['video'] } } },
    [CHAT]: { plugins: { video: { attachmentUploads: ['video'] } }, blockedUserIds: ['ou_blocked'] },
    oc_no_permission: {},
    oc_elsewhere: { plugins: { video: { attachmentUploads: ['video'] } } },
  },
}));
vi.stubEnv('CONFIG_PATH', configPath);
vi.stubEnv('CONTACTS_PATH', join(directory, 'contacts.json'));

const { buildContainer } = await import('./index');
const { TOKENS } = await import('./tokens');
const { messageAlias } = await import('../rendering');
const { loadEvents } = await import('../db');

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true });
});

describe('Feishu platform wiring', () => {
  it('builds the Feishu stack without TDLib and routes ingress into Pipeline', async () => {
    const container = buildContainer();
    try {
      await container.get(TOKENS.PLATFORM_IDENTITY).prepare();
      expect(container.get(TOKENS.PLATFORM_IDENTITY).botUserId()).toBe('ou_synthetic_bot');
      expect(sdk.createFeishuSdk).toHaveBeenCalledWith(
        { appId: 'cli_0123456789abcdef', appSecret: 'synthetic-secret', domain: 'feishu' },
        expect.anything(),
      );

      const driverInput = container.get(TOKENS.DRIVER_INPUT_BUS);
      const handleEvent = vi.fn();
      driverInput.attach({ handleEvent, handleTyping: vi.fn() });
      driverInput.activate();
      expect(container.get(TOKENS.DRIVER_PLATFORM).name).toBe('feishu');
      expect(container.get(TOKENS.DRIVER_PLATFORM).banSpammer).toBeUndefined();

      const runtime = container.get(TOKENS.PLATFORM_RUNTIME);
      runtime.startIngress();
      await runtime.start();
      await sdk.state.handlers!.onMessageReceive({
        sender: { sender_id: { open_id: 'ou_synthetic_alice' }, sender_type: 'user' },
        message: {
          message_id: 'om_1',
          create_time: '1760000000000',
          chat_id: CHAT,
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: 'hello' }),
        },
      });

      expect(loadEvents(container.get(TOKENS.DB), CHAT)).toMatchObject([
        { type: 'message', messageId: 'om_1', sender: { id: 'ou_synthetic_alice', displayName: 'Alice' } },
      ]);
      expect(handleEvent).toHaveBeenCalledWith(CHAT, expect.any(Array));
      // Feishu chatlogs carry the sender open_id, which outgoing mentions copy.
      const [, rendered] = handleEvent.mock.calls.at(-1) as [string, Array<{ content: Array<{ type: string; text?: string }> }>];
      expect(rendered[0]!.content[0]!.text).toContain('uid="ou_synthetic_alice"');
      expect(rendered[0]!.content[0]!.text).toContain('maintainer="true"');
      // Container exposes the trusted-id check for future permission gating;
      // it reads deployment config, never chat content.
      const isMaintainer = container.get(TOKENS.IS_MAINTAINER);
      expect(isMaintainer('ou_synthetic_alice')).toBe(true);
      expect(isMaintainer('ou_synthetic_stranger')).toBe(false);
      // Ingress and the driver platform share one participant cache.
      const driver = container.get(TOKENS.DRIVER_PLATFORM);
      await expect(driver.sendMessage(CHAT, '<at user_id="ou_synthetic_stranger">Visitor</at>')).rejects.toThrow('Unknown participant');
      await expect(driver.sendMessage(CHAT, '<at user_id="ou_synthetic_alice">Alice</at>')).resolves.toEqual({ messageId: 'om_sent' });

      await sdk.state.handlers!.onMessageReceive({
        sender: { sender_id: { open_id: 'ou_synthetic_alice' }, sender_type: 'user' },
        message: {
          message_id: 'om_image',
          create_time: '1760000001000',
          chat_id: CHAT,
          chat_type: 'group',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_v3_synthetic' }),
        },
      });

      // The registrar wires inbound attachments from the archived event while
      // outbound attachments stay unsupported (and unadvertised).
      const platform = container.get(TOKENS.DRIVER_PLATFORM);
      expect(platform.supportsOutboundAttachments).toBeUndefined();
      expect(platform.loadMessageAttachments?.(CHAT, 'om_image')).toEqual([
        { type: 'photo', fileKey: 'img_v3_synthetic' },
      ]);
      await expect(platform.downloadMessageMedia!(CHAT, 'om_image', 0)).resolves.toEqual(Buffer.from('synthetic-bytes'));
      expect(sdk.fake.api.getMessageResource).toHaveBeenCalledWith({
        messageId: 'om_image',
        fileKey: 'img_v3_synthetic',
        type: 'image',
      });

      const host = container.get(TOKENS.PLUGIN_HOST);
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(directory);
      try { await host.start(); } finally { cwd.mockRestore(); }
      const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
      try {
        expect(host.getTools('oc_no_permission')).toEqual([]);
        expect(host.getSystemPromptHints('oc_no_permission')).toEqual([]);
        const tool = host.getTools(CHAT).find(t => t.name === 'read_video')!;
        const video = async (id: string, sender = 'ou_synthetic_alice') => await sdk.state.handlers!.onMessageReceive({
          sender: { sender_id: { open_id: sender }, sender_type: 'user' },
          message: {
            chat_id: CHAT, chat_type: 'group', message_type: 'media', message_id: id, create_time: '1760000002000',
            content: JSON.stringify({ file_key: 'file_v3_clip' }),
          },
        });
        await video('om_video');
        await expect(platform.downloadMessageMedia!(CHAT, 'om_video', 0)).resolves.toBeUndefined();
        await video('om_blocked', 'ou_blocked');
        const input = { message_id: messageAlias(CHAT, 'om_video'), question: 'Why?' };
        expect(tool.validate(input).valid).toBe(true);
        await host.getTools('oc_elsewhere')[0]!.execute({ ...input, message_id: 'om_video' });
        await tool.execute({ ...input, message_id: 'om_blocked' });
        expect(sdk.fake.api.openMessageResource).not.toHaveBeenCalled();
        await tool.execute(input);
        expect(sdk.fake.api.openMessageResource).toHaveBeenCalledWith({
          messageId: 'om_video', fileKey: 'file_v3_clip', type: 'file',
        });
        await sdk.state.handlers!.onMessageRecalled({ message_id: 'om_video', chat_id: CHAT });
        await tool.execute(input);
        expect(sdk.fake.api.openMessageResource).toHaveBeenCalledTimes(1);
        expect(network).toHaveBeenCalledTimes(1);
      } finally {
        network.mockRestore();
        await host.stop();
      }

      await runtime.stop();
      expect(tdl.configure).not.toHaveBeenCalled();
      expect(tdl.createClient).not.toHaveBeenCalled();
    } finally {
      container.get(TOKENS.DB).$client.close();
      await container.dispose();
    }
  });
});
