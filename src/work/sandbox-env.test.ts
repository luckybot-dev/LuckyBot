import { execFileSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { buildExecScript, parseQueryOutput, shellQuote } from './sandbox-env';

const MARKER = '@@LUCKYBOT-WORK@@';

describe('shellQuote', () => {
  it('round-trips arbitrary text through bash', () => {
    for (const value of ['plain', 'it\'s', '$(rm -rf /)', 'a\nb', '\'\'', '`x` "y" \\z'])
      expect(execFileSync('/bin/bash', ['-c', `printf %s ${shellQuote(value)}`], { encoding: 'utf8' })).toBe(value);
  });
});

describe('buildExecScript', () => {
  it('quotes argv commands, cwd and env values', () => {
    expect(buildExecScript(['echo', 'a b'], '/w d', { FOO: 'x\'y' }))
      .toBe('cd \'/w d\' && export FOO=\'x\'\\\'\'y\'; \'echo\' \'a b\'');
  });

  it('passes string commands through unchanged', () => {
    expect(buildExecScript('ls | wc -l', '/w', undefined)).toBe('cd \'/w\' && ls | wc -l');
  });

  it('rejects invalid env names', () => {
    expect(() => buildExecScript('true', '/w', { 'A;rm': 'x' })).toThrow(/Invalid environment variable name/);
  });
});

describe('parseQueryOutput', () => {
  it('reads the framed payload after PTY noise and CRLF', () => {
    const payload = Buffer.from('hello\tworld').toString('base64');
    expect(parseQueryOutput(`motd noise\r\n${payload}\r\n${MARKER}0\r\n`))
      .toEqual({ code: 0, payload: Buffer.from('hello\tworld') });
  });

  it('keeps the exit code', () => {
    expect(parseQueryOutput(`\n${MARKER}3\n`)?.code).toBe(3);
  });

  it('returns undefined without a marker or with a bad code', () => {
    expect(parseQueryOutput('no marker here\n')).toBeUndefined();
    expect(parseQueryOutput(`x\n${MARKER}abc\n`)).toBeUndefined();
  });
});
