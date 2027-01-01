import { useGlobalLogger } from '@guiiai/logg';

import { loginTelegram } from '../plugins/src/adapters/telegram/login';
import { loadConfig, requireTelegramConfig } from '../src/config/config';

loginTelegram(requireTelegramConfig(loadConfig())).catch(err => {
  useGlobalLogger('login').withError(err).error('Login failed');
  process.exit(1);
});
