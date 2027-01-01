import type { Registrar } from '../registrar';
import { TOKENS } from '../tokens';

// Selects the configured platform's implementation for the platform-neutral
// tokens. Factories are lazy, so the other platform is never constructed.
export const registerPlatform = ({ get, register }: Registrar): void => {
  const selected = () => get(TOKENS.CONFIG).platform === 'feishu'
    ? get(TOKENS.FEISHU_ADAPTER)
    : get(TOKENS.TELEGRAM_ADAPTER);

  register(TOKENS.PLATFORM_IDENTITY, () => selected().identity);
  register(TOKENS.DRIVER_PLATFORM, () => selected().driver);
  register(TOKENS.PLATFORM_RUNTIME, () => selected().runtime);
};
