import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { SKILL_SCAN_SCRIPT, parseSkillScan, renderSkillIndex } from './skills';

const root = mkdtempSync(join(tmpdir(), 'work-skills-'));
execFileSync('git', ['init', '-q'], { cwd: root });
afterAll(() => rmSync(root, { recursive: true }));

const skill = (dir: string, content?: string) => {
  mkdirSync(join(root, 'skills', dir), { recursive: true });
  if (content !== undefined) writeFileSync(join(root, 'skills', dir, 'SKILL.md'), content);
};

const file = (path: string, content = 'x') => {
  mkdirSync(join(root, 'skills', path, '..'), { recursive: true });
  writeFileSync(join(root, 'skills', path), content);
};

const scan = () => parseSkillScan(execFileSync('/bin/bash', ['-c', `cd ${root} && ${SKILL_SCAN_SCRIPT}`], { encoding: 'utf8' }));

describe('skill discovery', () => {
  it('returns nothing for an empty skills directory', () => {
    mkdirSync(join(root, 'skills'), { recursive: true });
    expect(scan()).toEqual({ skills: [], invalid: [] });
    expect(renderSkillIndex(scan())).toBe('');
  });

  it('indexes valid skills and reports each spec violation', () => {
    skill('bigram-count', '---\nname: bigram-count\ndescription: >\n  Count Chinese character bigrams in a text file.\n---\n\n# Bigram count\n');
    skill('bigram_count', '---\nname: bigram_count\ndescription: x\n---\n');
    skill('other-name', '---\nname: something-else\ndescription: x\n---\n');
    skill('no-front', '# Just markdown\n');
    skill('no-desc', '---\nname: no-desc\n---\n');
    skill('empty-dir');
    skill('Old_Skill');
    skill('renamed_half', '---\nname: renamed-half\ndescription: x\n---\n');
    const result = scan();
    expect(result.skills).toEqual([{ dir: 'bigram-count', name: 'bigram-count', description: 'Count Chinese character bigrams in a text file.' }]);
    expect(Object.fromEntries(result.invalid.map(s => [s.dir, s.problem]))).toEqual({
      'bigram_count': expect.stringMatching(/lowercase letters.*git mv skills\/bigram_count skills\/bigram-count/),
      'other-name': '`name` (something-else) must match the directory name; rename it with `git mv skills/other-name skills/something-else` or change `name`',
      'no-front': expect.stringMatching(/frontmatter/),
      'no-desc': expect.stringMatching(/description/),
      'empty-dir': 'no SKILL.md',
      'Old_Skill': 'no SKILL.md; the directory name is not a valid skill name; rename it with `git mv skills/Old_Skill skills/old-skill`',
      // One rename hint, not a second one for the directory name.
      'renamed_half': '`name` (renamed-half) must match the directory name; rename it with `git mv skills/renamed_half skills/renamed-half` or change `name`',
    });
    const index = renderSkillIndex(result);
    expect(index).toContain('<skill name="bigram-count" location="skills/bigram-count/SKILL.md">Count Chinese character bigrams in a text file.</skill>');
    expect(index).toContain('- skills/empty-dir/: no SKILL.md');
  });

  it('rejects consecutive and edge hyphens', () => {
    for (const name of ['-a', 'a-', 'a--b', 'A-b']) {
      const out = `\n@@SKILL ${name}\n---\nname: ${name}\ndescription: d\n---\n`;
      expect(parseSkillScan(out).invalid).toHaveLength(1);
    }
  });

  it('reports files outside the skill layout but keeps the skill indexed', () => {
    skill('tidy', '---\nname: tidy\ndescription: Tidy skill.\n---\n');
    file('tidy/scripts/run.py');
    file('tidy/references/usage.md');
    file('tidy/assets/template.txt');
    file('tidy/LICENSE.txt');
    // Ignored by git: not counted.
    file('tidy/scripts/__pycache__/run.cpython-312.pyc');
    writeFileSync(join(root, '.gitignore'), '__pycache__/\n');
    skill('messy', '---\nname: messy\ndescription: Messy skill.\n---\n');
    file('messy/count.py');
    file('messy/sample_zh.txt');
    file('messy/runs/1.txt');
    file('messy/scripts/ok.py');
    for (let i = 0; i < 12; i++) file(`hoard/data${String(i).padStart(2, '0')}.txt`);

    const result = scan();
    expect(result.skills.map(s => s.dir)).toEqual(expect.arrayContaining(['tidy', 'messy']));
    const problems = Object.fromEntries(result.invalid.map(s => [s.dir, s.problem]));
    expect(problems.tidy).toBeUndefined();
    expect(problems.messy).toBe('holds count.py, runs/, sample_zh.txt besides SKILL.md, scripts/, references/, assets/; move code to scripts/, docs to references/, templates to assets/, and job inputs, results and run logs to notes/ or delete them');
    expect(problems.hoard).toMatch(/^no SKILL.md; holds data00.txt, .*data09.txt and 2 more besides/);
    expect(renderSkillIndex(result)).toContain('<skill name="messy" location="skills/messy/SKILL.md">Messy skill.</skill>');
  });
});
