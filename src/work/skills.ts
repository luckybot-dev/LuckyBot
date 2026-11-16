import { parse } from 'yaml';

// Agent Skills (https://agentskills.io/specification): a skill is a directory
// holding SKILL.md, YAML frontmatter (`name`, `description`) plus Markdown.
// pi-durable has no skill support, so the work session does discovery itself:
// each job's input starts with the name/description/location index, and the
// model activates a skill by reading its SKILL.md (progressive disclosure).
// Skills are either written by the work session or installed by maintainers;
// both go through the same checks.

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 64;
const DESCRIPTION_MAX = 1024;
/** Bytes of each SKILL.md the scan reads; frontmatter sits at the top. */
export const SKILL_SCAN_BYTES = 4096;
const SEPARATOR = '@@SKILL ';
const HEAD_MARK = '@@HEAD\n';
/**
 * Top-level entries a skill may hold: the spec's SKILL.md and optional
 * directories, plus a license file that installed skills often carry. A skill
 * is reusable experience; job inputs, results and run logs belong in notes/.
 * Stricter than the spec, which allows any extra file.
 */
const ALLOWED_TOP_LEVEL = /^(?:SKILL\.md|scripts\/|references\/|assets\/|LICEN[CS]E(?:\.[A-Za-z0-9]+)?)$/;
const LISTED_EXTRAS_MAX = 10;

export interface SkillEntry {
  /** Directory name under skills/. */
  dir: string;
  name: string;
  description: string;
}

export interface InvalidSkill {
  dir: string;
  problem: string;
}

/**
 * Shell script printing, for every `skills/<dir>/`, its top-level entries (from
 * git, so ignored files such as __pycache__ do not count; directories end in
 * `/`) and the head of its SKILL.md. Runs at the workspace root, a git repo.
 */
export const SKILL_SCAN_SCRIPT = [
  'for d in skills/*/; do',
  '  [ -d "$d" ] || continue',
  `  printf '\\n${SEPARATOR}%s\\n' "$(basename "$d")"`,
  '  (cd "$d" && git -c core.quotePath=false ls-files -co --exclude-standard) | sed \'s|/.*|/|\' | sort -u',
  "  printf '@@HEAD\\n'",
  `  if [ -f "$d/SKILL.md" ]; then head -c ${SKILL_SCAN_BYTES} "$d/SKILL.md"; else printf '@@MISSING'; fi`,
  'done',
].join('\n');

/** A conforming name derived from a directory name, for the rename hint. */
const suggestName = (dir: string) =>
  dir.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, NAME_MAX).replace(/-+$/, '');

const renameHint = (dir: string, name: string) => `rename it with \`git mv skills/${dir} skills/${name}\``;

type BodyResult = SkillEntry | (InvalidSkill & { hasRenameHint?: true });

const validateBody = (dir: string, head: string): BodyResult => {
  if (head.trim() === '@@MISSING') return { dir, problem: 'no SKILL.md' };
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(head);
  if (!match) return { dir, problem: 'SKILL.md does not start with YAML frontmatter' };
  let meta: unknown;
  try {
    meta = parse(match[1]!);
  } catch {
    return { dir, problem: 'frontmatter is not valid YAML' };
  }
  const { name, description } = (meta ?? {}) as { name?: unknown; description?: unknown };
  if (typeof name !== 'string' || name.length === 0 || name.length > NAME_MAX || !NAME_RE.test(name))
    return { dir, problem: '`name` must be 1-64 lowercase letters, digits and single hyphens, not starting or ending with a hyphen' };
  if (name !== dir)
    return { dir, problem: `\`name\` (${name}) must match the directory name; ${renameHint(dir, name)} or change \`name\``, hasRenameHint: true };
  if (typeof description !== 'string' || description.trim().length === 0 || description.length > DESCRIPTION_MAX)
    return { dir, problem: '`description` must be 1-1024 characters' };
  return { dir, name, description: description.trim() };
};

const validate = (dir: string, head: string): SkillEntry | InvalidSkill => {
  const result = validateBody(dir, head);
  // An invalid directory name can never match a valid `name`. The live
  // simulation fixed only SKILL.md and kept the directory, so the hint names
  // the rename explicitly.
  if ('problem' in result && result.hasRenameHint) return { dir, problem: result.problem };
  if (NAME_RE.test(dir) && dir.length <= NAME_MAX) return result;
  const suggestion = suggestName(dir);
  const dirProblem = `the directory name is not a valid skill name${suggestion ? `; ${renameHint(dir, suggestion)}` : ''}`;
  return { dir, problem: 'problem' in result ? `${result.problem}; ${dirProblem}` : dirProblem };
};

const layoutProblem = (entries: string[]): string | undefined => {
  const extras = entries.filter(e => !ALLOWED_TOP_LEVEL.test(e));
  if (extras.length === 0) return undefined;
  const listed = extras.slice(0, LISTED_EXTRAS_MAX).join(', ');
  const more = extras.length > LISTED_EXTRAS_MAX ? ` and ${extras.length - LISTED_EXTRAS_MAX} more` : '';
  return `holds ${listed}${more} besides SKILL.md, scripts/, references/, assets/; move code to scripts/, docs to references/, templates to assets/, and job inputs, results and run logs to notes/ or delete them`;
};

/**
 * `skills` are indexed (valid frontmatter); `invalid` lists every directory
 * with a problem. A skill with valid frontmatter but extra files is in both:
 * it stays usable while the layout problem is reported.
 */
export const parseSkillScan = (output: string): { skills: SkillEntry[]; invalid: InvalidSkill[] } => {
  const skills: SkillEntry[] = [];
  const invalid: InvalidSkill[] = [];
  for (const block of output.split(`\n${SEPARATOR}`).slice(1)) {
    const newline = block.indexOf('\n');
    const dir = (newline === -1 ? block : block.slice(0, newline)).trim();
    const rest = newline === -1 ? '' : block.slice(newline + 1);
    const mark = rest.indexOf(HEAD_MARK);
    const entries = (mark === -1 ? '' : rest.slice(0, mark)).split('\n').filter(Boolean);
    const result = validate(dir, mark === -1 ? rest : rest.slice(mark + HEAD_MARK.length));
    const layout = layoutProblem(entries);
    if ('problem' in result) {
      invalid.push(layout ? { dir, problem: `${result.problem}; ${layout}` } : result);
      continue;
    }
    skills.push(result);
    if (layout) invalid.push({ dir, problem: layout });
  }
  return { skills, invalid };
};

/** The index prepended to a job's input; empty when there are no skill directories. */
export const renderSkillIndex = (scan: { skills: SkillEntry[]; invalid: InvalidSkill[] }): string => {
  if (scan.skills.length === 0 && scan.invalid.length === 0) return '';
  const lines = ['<available_skills>'];
  for (const s of scan.skills)
    lines.push(`<skill name="${s.name}" location="skills/${s.dir}/SKILL.md">${s.description}</skill>`);
  lines.push('</available_skills>');
  if (scan.invalid.length > 0) {
    lines.push('These skill directories break the Agent Skills format or the workspace layout; fix them when you use them:');
    for (const s of scan.invalid) lines.push(`- skills/${s.dir}/: ${s.problem}`);
  }
  return lines.join('\n');
};
