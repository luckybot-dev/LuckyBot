import { execFile } from 'node:child_process';

import type { RuntimeConfig } from '../config/config';

export const createWorkspaceReader = (runtime: Pick<RuntimeConfig, 'readFile' | 'readFileSizeLimit'>) =>
  (path: string): Promise<Buffer> =>
    new Promise<Buffer>((resolve, reject) => {
      const command = runtime.readFile;
      const child = execFile(
        command[0]!,
        [...command.slice(1), path],
        {
          timeout: 60_000,
          maxBuffer: runtime.readFileSizeLimit + 1024,
          encoding: null,
        },
        (error, stdout) => {
          if (error) {
            reject(new Error(`readFile failed: ${error.message}`));
            return;
          }
          if (stdout.length > runtime.readFileSizeLimit) {
            reject(new Error(`File too large: ${stdout.length} bytes exceeds limit of ${runtime.readFileSizeLimit} bytes`));
            return;
          }
          resolve(stdout);
        },
      );
      if (!child.stdin) throw new Error('Runtime read command has no stdin stream');
      child.stdin.end();
    });
