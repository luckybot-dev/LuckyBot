import { spawn } from 'node:child_process';
import { posix } from 'node:path';

import type { Context } from '@earendil-works/chord/context';
import type {
  BinaryReader,
  DirReader,
  ExecutionEnv,
  FileInfo,
  FileKind,
  Result,
  ShellExecOptions,
  ShellExecResult,
  TextLine,
  TextLineReader,
} from '@earendil-works/pi-durable/env';
import { ExecutionError, FileError, LineScanner, StreamDecoder, err, ok } from '@earendil-works/pi-durable/env';

export interface SandboxEnvOptions {
  id: string;
  /** Absolute sandbox path; every relative tool path resolves against it. */
  cwd: string;
  /** Absolute sandbox directory for createTempDir/createTempFile. It must lie
   * under the `sandbox-fs` root, or the read/write commands cannot reach it. */
  tmpDir: string;
  /** `runtime.shell` argv; the command is appended as one argument. */
  shell: readonly string[];
  /** `runtime.readFile` argv; the path is appended, contents come on stdout. */
  readFile: readonly string[];
  /** `runtime.writeFile` argv; the path is appended, contents go on stdin. */
  writeFile: readonly string[];
  /** Reads above this size fail with `invalid` instead of being buffered. */
  readFileSizeLimit: number;
}

type RunOutcome =
  | { kind: 'exit'; code: number; stdout: Buffer }
  | { kind: 'spawn_error'; error: Error }
  | { kind: 'aborted' }
  | { kind: 'timeout' };

interface RunOptions {
  stdin?: Uint8Array;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Streams stdout instead of buffering it. */
  onChunk?: (chunk: Buffer) => void;
}

const run = (argv: readonly string[], options: RunOptions): Promise<RunOutcome> =>
  new Promise(resolve => {
    if (options.signal?.aborted) {
      resolve({ kind: 'aborted' });
      return;
    }
    const child = spawn(argv[0]!, argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stopped: 'aborted' | 'timeout' | undefined;
    let settled = false;
    const finish = (outcome: RunOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    // Killing the local ssh client is enough: sandbox-exec runs the remote side
    // under a PTY, whose hangup kills the remote process group.
    const stop = (reason: 'aborted' | 'timeout') => {
      stopped = reason;
      child.kill('SIGTERM');
    };
    const onAbort = () => stop('aborted');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => stop('timeout'), options.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (options.onChunk) options.onChunk(chunk);
      else chunks.push(chunk);
    });
    // stderr carries sandbox-fs / ssh diagnostics; it is merged into the
    // output for exec and kept for file errors.
    child.stderr.on('data', (chunk: Buffer) => {
      if (options.onChunk) options.onChunk(chunk);
      else chunks.push(chunk);
    });
    child.on('error', error => finish({ kind: 'spawn_error', error }));
    child.on('close', code => {
      if (stopped) finish({ kind: stopped });
      else finish({ kind: 'exit', code: code ?? 1, stdout: Buffer.concat(chunks) });
    });
    child.stdin.on('error', () => { /* reported through close/exit */ });
    child.stdin.end(options.stdin);
  });

/** POSIX single-quote escaping for a bash command string. */
export const shellQuote = (value: string): string => `'${value.replaceAll('\'', '\'\\\'\'')}'`;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Builds the remote script for `exec`: cd, exported env, then the command. */
export const buildExecScript = (command: string | readonly string[], cwd: string, env: Record<string, string> | undefined): string => {
  const exports = Object.entries(env ?? {}).map(([name, value]) => {
    if (!ENV_NAME.test(name)) throw new Error(`Invalid environment variable name: ${name}`);
    return `export ${name}=${shellQuote(value)}; `;
  }).join('');
  const body = typeof command === 'string' ? command : command.map(shellQuote).join(' ');
  return `cd ${shellQuote(cwd)} && ${exports}${body}`;
};

// Structured queries go through the PTY shell, which may rewrite bytes and
// prepend noise; the payload is base64-wrapped and framed by a marker so only
// the final framed line is parsed.
const MARKER = '@@LUCKYBOT-WORK@@';
export const buildQueryScript = (script: string): string =>
  `set -o pipefail; { ${script}; } 2>/dev/null | base64 -w0; printf '\\n${MARKER}%d\\n' "$?"`;

export const parseQueryOutput = (output: string): { code: number; payload: Buffer } | undefined => {
  const lines = output.replaceAll('\r', '').split('\n');
  for (let i = lines.length - 1; i > 0; i--) {
    const line = lines[i]!;
    if (!line.startsWith(MARKER)) continue;
    const code = Number(line.slice(MARKER.length));
    if (!Number.isInteger(code)) return undefined;
    return { code, payload: Buffer.from(lines[i - 1]!, 'base64') };
  }
  return undefined;
};

// Exit codes used by the query scripts below.
const RC_NOT_FOUND = 3;
const RC_NOT_DIRECTORY = 4;
const RC_IS_DIRECTORY = 5;
const RC_EXISTS = 6;

const KIND_BY_TYPE: Record<string, FileKind> = { f: 'file', d: 'directory', l: 'symlink' };

const parseInfoLine = (line: string, dir: string): FileInfo | undefined => {
  // `%y\t%s\t%T@\t%f`: type, size, mtime seconds (fractional), name last so
  // tabs inside a name stay intact.
  const [type, size, mtime, ...nameParts] = line.split('\t');
  const name = nameParts.join('\t');
  if (type === undefined || size === undefined || mtime === undefined || name === '') return undefined;
  return {
    name,
    path: posix.join(dir, name),
    kind: KIND_BY_TYPE[type] ?? 'file',
    size: Number(size),
    mtimeMs: Math.round(Number(mtime) * 1000),
  };
};

const notSupported = <T>(what: string, path?: string): Result<T, FileError> =>
  err(new FileError('not_supported', `${what} is not supported in the sandbox work environment`, path));

/**
 * pi-durable `ExecutionEnv` backed by `sandbox-exec`.
 *
 * Every file operation and command runs in the SSH sandbox; nothing touches
 * the bot's local filesystem. Shell output is one merged stream (sandbox-exec
 * runs commands under a PTY), so every chunk is reported as `stdout`.
 *
 * Deliberately omitted:
 * - `spill`: a spill file would live on the bot host, where the model's own
 *   read tool (which reads the sandbox) could never open it. Output is
 *   streamed in full and the bash tool's own truncation applies.
 * - `window`: output is delivered chunk by chunk without rate limiting.
 * - `watch` and `listFiles`: no tool in the coding set needs them.
 * - `inheritEnv`: the remote environment is the sandbox user's login env;
 *   the bot process environment never crosses into the sandbox.
 */
export const createSandboxEnv = (options: SandboxEnvOptions): ExecutionEnv => {
  const { id, cwd, tmpDir, shell, readFile, writeFile, readFileSizeLimit } = options;

  const resolve = (path: string): string => posix.resolve(cwd, path);

  const query = async (script: string, context: Context): Promise<Result<{ code: number; payload: Buffer }, FileError>> => {
    const outcome = await run([...shell, buildQueryScript(script)], { signal: context.abortSignal ?? undefined });
    if (outcome.kind === 'aborted') return err(new FileError('aborted', 'Sandbox query aborted'));
    if (outcome.kind === 'timeout') return err(new FileError('unknown', 'Sandbox query timed out'));
    if (outcome.kind === 'spawn_error') return err(new FileError('unknown', `Sandbox unavailable: ${outcome.error.message}`, undefined, outcome.error));
    const parsed = parseQueryOutput(outcome.stdout.toString('utf8'));
    if (!parsed) return err(new FileError('unknown', `Sandbox query failed (exit ${outcome.code}): ${outcome.stdout.toString('utf8').slice(0, 500)}`));
    return ok(parsed);
  };

  const fail = (code: number, path: string, what: string): FileError => {
    if (code === RC_NOT_FOUND) return new FileError('not_found', `No such file or directory: ${path}`, path);
    if (code === RC_NOT_DIRECTORY) return new FileError('not_directory', `Not a directory: ${path}`, path);
    if (code === RC_IS_DIRECTORY) return new FileError('is_directory', `Is a directory: ${path}`, path);
    if (code === RC_EXISTS) return new FileError('invalid', `Already exists: ${path}`, path);
    return new FileError('unknown', `${what} failed (exit ${code}): ${path}`, path);
  };

  /** Runs a mutating script; exit 0 is success. */
  const mutate = async (script: string, path: string, what: string, context: Context): Promise<Result<void, FileError>> => {
    const result = await query(script, context);
    if (!result.ok) return result;
    return result.value.code === 0 ? ok(undefined) : err(fail(result.value.code, path, what));
  };

  const fileInfo = async (path: string, context: Context, follow = true): Promise<Result<FileInfo, FileError>> => {
    const abs = resolve(path);
    const q = shellQuote(abs);
    const result = await query(
      `[ -e ${q} ] || [ -L ${q} ] || exit ${RC_NOT_FOUND}; find ${follow ? '-L ' : ''}${q} -maxdepth 0 -printf '%y\\t%s\\t%T@\\t%f'`,
      context,
    );
    if (!result.ok) return result;
    if (result.value.code !== 0) return err(fail(result.value.code, abs, 'stat'));
    const info = parseInfoLine(result.value.payload.toString('utf8'), posix.dirname(abs));
    if (!info) return err(new FileError('unknown', `Unparseable file info for ${abs}`, abs));
    return ok({ ...info, path: abs, name: posix.basename(abs) });
  };

  const readBinaryFile = async (path: string, context: Context): Promise<Result<Uint8Array, FileError>> => {
    const info = await fileInfo(path, context);
    if (!info.ok) return info;
    if (info.value.kind === 'directory') return err(new FileError('is_directory', `Is a directory: ${info.value.path}`, info.value.path));
    if (info.value.size > readFileSizeLimit)
      return err(new FileError('invalid', `File too large: ${info.value.size} bytes exceeds ${readFileSizeLimit}`, info.value.path));
    const outcome = await run([...readFile, info.value.path], { signal: context.abortSignal ?? undefined });
    if (outcome.kind === 'aborted') return err(new FileError('aborted', 'Read aborted', info.value.path));
    if (outcome.kind !== 'exit') return err(new FileError('unknown', `Read failed: ${outcome.kind}`, info.value.path));
    if (outcome.code !== 0)
      return err(new FileError('unknown', `Read failed (exit ${outcome.code}): ${outcome.stdout.toString('utf8').slice(0, 500)}`, info.value.path));
    return ok(new Uint8Array(outcome.stdout));
  };

  const readTextFile = async (path: string, context: Context): Promise<Result<string, FileError>> => {
    const bytes = await readBinaryFile(path, context);
    if (!bytes.ok) return bytes;
    return ok(new StreamDecoder().decode(bytes.value) + new StreamDecoder().decode());
  };

  const splitLines = (text: string): TextLine[] => {
    if (text === '') return [];
    const parts = text.split('\n');
    const last = parts.pop()!;
    const lines: TextLine[] = parts.map(line => ({ text: line.endsWith('\r') ? line.slice(0, -1) : line, terminated: true }));
    if (last !== '') lines.push({ text: last, terminated: false });
    return lines;
  };

  const writeBytes = async (abs: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> => {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    // sandbox-fs creates parent directories itself.
    const outcome = await run([...writeFile, abs], { stdin: bytes, signal: context.abortSignal ?? undefined });
    if (outcome.kind === 'aborted') return err(new FileError('aborted', 'Write aborted', abs));
    if (outcome.kind !== 'exit') return err(new FileError('unknown', `Write failed: ${outcome.kind}`, abs));
    if (outcome.code !== 0)
      return err(new FileError('unknown', `Write failed (exit ${outcome.code}): ${outcome.stdout.toString('utf8').slice(0, 500)}`, abs));
    return ok(undefined);
  };

  const listDir = async (path: string, context: Context): Promise<Result<FileInfo[], FileError>> => {
    const abs = resolve(path);
    const q = shellQuote(abs);
    const result = await query(
      `[ -e ${q} ] || exit ${RC_NOT_FOUND}; [ -d ${q} ] || exit ${RC_NOT_DIRECTORY}; find ${q} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0'`,
      context,
    );
    if (!result.ok) return result;
    if (result.value.code !== 0) return err(fail(result.value.code, abs, 'list'));
    const entries = result.value.payload.toString('utf8').split('\0')
      .filter(line => line !== '')
      .map(line => parseInfoLine(line, abs))
      .filter((info): info is FileInfo => info !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name));
    return ok(entries);
  };

  const exec = async (
    command: string | readonly string[],
    execOptions: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> => {
    let script: string;
    try {
      script = buildExecScript(command, execOptions?.cwd === undefined ? cwd : resolve(execOptions.cwd), execOptions?.env);
    } catch (error) {
      return err(new ExecutionError('spawn_error', (error as Error).message));
    }
    const decoder = new StreamDecoder();
    const onOutput = execOptions?.onOutput;
    let callbackError: Error | undefined;
    const emit = (text: string) => {
      if (!onOutput || text === '' || callbackError) return;
      try {
        onOutput(text, context, { stream: 'stdout' });
      } catch (error) {
        callbackError = error as Error;
      }
    };
    const outcome = await run([...shell, script], {
      signal: context.abortSignal ?? undefined,
      timeoutMs: execOptions?.timeout === undefined ? undefined : execOptions.timeout * 1000,
      onChunk: chunk => emit(decoder.decode(chunk)),
    });
    emit(decoder.decode());
    if (callbackError) return err(new ExecutionError('callback_error', callbackError.message, callbackError));
    if (outcome.kind === 'aborted') return err(new ExecutionError('aborted', 'Command aborted'));
    if (outcome.kind === 'timeout') return err(new ExecutionError('timeout', `Command timed out after ${execOptions?.timeout}s`));
    if (outcome.kind === 'spawn_error') return err(new ExecutionError('spawn_error', `Sandbox unavailable: ${outcome.error.message}`, outcome.error));
    return ok({ exitCode: outcome.code });
  };

  const env: ExecutionEnv = {
    id,
    cwd,

    absolutePath: async path => ok(resolve(path)),
    joinPath: async parts => ok(posix.join(...parts)),
    canonicalPath: async (path, context) => {
      const abs = resolve(path);
      const result = await query(`realpath -m -- ${shellQuote(abs)}`, context);
      if (!result.ok) return result;
      if (result.value.code !== 0) return ok(abs);
      return ok(result.value.payload.toString('utf8').trim() || abs);
    },

    exists: async (path, context) => {
      const q = shellQuote(resolve(path));
      const result = await query(`[ -e ${q} ] || [ -L ${q} ]`, context);
      if (!result.ok) return result;
      return ok(result.value.code === 0);
    },
    fileInfo: (path, context) => fileInfo(path, context),
    listDir,
    openDirReader: async (path, context) => {
      const listed = await listDir(path, context);
      if (!listed.ok) return listed;
      let offset = 0;
      const reader: DirReader = {
        next: async maxEntries => {
          const entries = listed.value.slice(offset, offset + maxEntries);
          offset += entries.length;
          return ok({ entries, done: offset >= listed.value.length });
        },
        close: async () => {},
      };
      return ok(reader);
    },

    readBinaryFile,
    readTextFile,
    readTextLines: async (path, lineOptions, context) => {
      const text = await readTextFile(path, context);
      if (!text.ok) return text;
      const lines = splitLines(text.value).map(line => line.text);
      return ok(lineOptions?.maxLines === undefined ? lines : lines.slice(0, lineOptions.maxLines));
    },
    openTextLineReader: async (path, context) => {
      const text = await readTextFile(path, context);
      if (!text.ok) return text;
      const lines = splitLines(text.value);
      let index = 0;
      const reader: TextLineReader = {
        readLine: async () => ok(lines[index++]),
        close: async () => {},
      };
      return ok(reader);
    },
    // The sandbox has no random-access read, so the reader buffers the whole
    // file once (bounded by readFileSizeLimit) and serves slices from memory.
    openBinaryReader: async (path, readerOptions, context) => {
      const info = await fileInfo(path, context, !readerOptions?.noFollow);
      if (!info.ok) return info;
      if (readerOptions?.noFollow && info.value.kind === 'symlink')
        return err(new FileError('invalid', `Refusing to follow symlink: ${info.value.path}`, info.value.path));
      const bytes = await readBinaryFile(info.value.path, context);
      if (!bytes.ok) return bytes;
      const data = bytes.value;
      const reader: BinaryReader = {
        info: async () => ok({ ...info.value, size: data.length }),
        read: async (offset, length) => ok(data.subarray(offset, Math.min(data.length, offset + length))),
        scanLines: async scanOptions => {
          const scanner = new LineScanner(scanOptions.startLine, scanOptions.endLine);
          scanner.push(data);
          return ok(scanner.finish());
        },
        close: async () => {},
      };
      return ok(reader);
    },

    writeFile: (path, content, context) => writeBytes(resolve(path), content, context),
    appendFile: async (path, content, context) => {
      const abs = resolve(path);
      const present = await env.exists(abs, context);
      if (!present.ok) return present;
      let existing: Uint8Array = new Uint8Array();
      if (present.value) {
        const read = await readBinaryFile(abs, context);
        if (!read.ok) return read;
        existing = read.value;
      }
      const added = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      return await writeBytes(abs, Buffer.concat([existing, added]), context);
    },
    truncateFile: (path, size, context) => {
      const abs = resolve(path);
      return mutate(`[ -e ${shellQuote(abs)} ] || exit ${RC_NOT_FOUND}; truncate -s ${Math.max(0, Math.floor(size))} -- ${shellQuote(abs)}`, abs, 'truncate', context);
    },
    flushFile: async () => ok(undefined),
    renameFile: (sourcePath, destinationPath, context) => {
      const from = resolve(sourcePath);
      const to = resolve(destinationPath);
      return mutate(
        `[ -e ${shellQuote(from)} ] || [ -L ${shellQuote(from)} ] || exit ${RC_NOT_FOUND}; mkdir -p -- ${shellQuote(posix.dirname(to))} && mv -f -T -- ${shellQuote(from)} ${shellQuote(to)}`,
        from,
        'rename',
        context,
      );
    },
    createDir: (path, dirOptions, context) => {
      const abs = resolve(path);
      const q = shellQuote(abs);
      return mutate(
        dirOptions?.recursive
          ? `mkdir -p -- ${q}`
          : `[ -e ${q} ] && exit ${RC_EXISTS}; [ -d ${shellQuote(posix.dirname(abs))} ] || exit ${RC_NOT_FOUND}; mkdir -- ${q}`,
        abs,
        'mkdir',
        context,
      );
    },
    remove: (path, removeOptions, context) => {
      const abs = resolve(path);
      const q = shellQuote(abs);
      const guard = removeOptions?.force ? '' : `[ -e ${q} ] || [ -L ${q} ] || exit ${RC_NOT_FOUND}; `;
      const dirGuard = removeOptions?.recursive ? '' : `[ -d ${q} ] && [ ! -L ${q} ] && exit ${RC_IS_DIRECTORY}; `;
      return mutate(`${guard}${dirGuard}rm -f ${removeOptions?.recursive ? '-r ' : ''}-- ${q}`, abs, 'remove', context);
    },
    createTempDir: async (prefix, context) => {
      const result = await query(`mkdir -p -- ${shellQuote(tmpDir)} && mktemp -d -p ${shellQuote(tmpDir)} ${shellQuote(`${prefix ?? 'tmp-'}XXXXXX`)}`, context);
      if (!result.ok) return result;
      if (result.value.code !== 0) return err(fail(result.value.code, tmpDir, 'mktemp'));
      return ok(result.value.payload.toString('utf8').trim());
    },
    createTempFile: async (tempOptions, context) => {
      const template = `${tempOptions?.prefix ?? 'tmp-'}XXXXXX${tempOptions?.suffix ?? ''}`;
      const result = await query(
        `mkdir -p -- ${shellQuote(tmpDir)} && mktemp -p ${shellQuote(tmpDir)} ${tempOptions?.suffix ? `--suffix=${shellQuote(tempOptions.suffix)} ${shellQuote(`${tempOptions.prefix ?? 'tmp-'}XXXXXX`)}` : shellQuote(template)}`,
        context,
      );
      if (!result.ok) return result;
      if (result.value.code !== 0) return err(fail(result.value.code, tmpDir, 'mktemp'));
      return ok(result.value.payload.toString('utf8').trim());
    },
    watch: async targets => notSupported('watch', targets[0]?.path),

    exec,
    cleanup: async () => {},
  };
  return env;
};
