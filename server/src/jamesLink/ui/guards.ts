import path from 'node:path';
import { loginHome } from '../../homes.js';
import { getGeneratedFile } from '../../files/generatedFiles.js';
import { resolveProjectFileLink } from '../../files/projectFileLinks.js';
import { realOf } from './fileAccess.js';
import type { UserRow } from '../../db/db.js';
import type { Guard, GuardInput, UiRule } from './types.js';

/**
 * Checks that run before a request reaches the app's own route. File roots
 * resolve the same way routes/files.ts does; the path rules are fileAccess.ts.
 */

const text = (value: unknown) => (typeof value === 'string' ? value : '');

function projectDir({ ctx }: GuardInput, projectId: string): string | null {
  const row = ctx.db.prepare('SELECT slug, root_dir FROM projects WHERE id = ?').get(projectId) as { slug: string; root_dir: string | null } | undefined;
  return row ? path.resolve(row.root_dir ?? path.join(ctx.config.dataDir, 'workspaces', 'projects', row.slug)) : null;
}

function rootDir(g: GuardInput, root: string): string | null {
  if (root.startsWith('project:')) return projectDir(g, root.slice('project:'.length));
  return ({ home: loginHome(), source: g.ctx.config.sourceDir, data: g.ctx.config.dataDir, system: '/' } as Record<string, string>)[root] ?? null;
}

/** The absolute path a files route would use, or null when that route itself answers 400. */
function resolved(g: GuardInput, root: unknown, rel: unknown): string | null {
  const base = rootDir(g, text(root));
  if (!base || path.isAbsolute(text(rel))) return null;
  return path.resolve(base, text(rel));
}
const BAD_PATH = 'send root (project:<id>, home, source or data) and a path relative to it';

const ONE_FILE = 'image serves a second file; ask for that file by its own path';
export const filesRead: Guard = (g) => {
  if (g.query.image !== undefined) return ONE_FILE;
  const abs = resolved(g, g.query.root, g.query.path);
  return abs ? g.files.openable(abs) : BAD_PATH;
};
/** A folder listing leaves out what James may not open. */
export const filesListed: NonNullable<UiRule['transform']> = (body, g) => {
  const dir = resolved(g, g.query.root, g.query.path);
  return dir && Array.isArray(body?.entries) ? { ...body, entries: body.entries.filter((e: { name: string }) => g.files.readable(path.join(dir, e.name)) === null) } : body;
};
export const filesResolve: Guard = (g) => {
  const root = rootDir(g, text(g.query.root));
  if (!root || !text(g.query.root).startsWith('project:')) return BAD_PATH;
  const found = resolveProjectFileLink(root, text(g.query.target));
  return found.ok ? g.files.readable(found.absolutePath) : null;
};
export const filesWrite: Guard = (g) => {
  const abs = resolved(g, g.body.root, g.body.path);
  return abs ? g.files.writable(abs) : BAD_PATH;
};
export const filesMkdir: Guard = (g) => {
  const abs = resolved(g, g.body.root, g.body.path);
  return abs ? g.files.folder(abs) : BAD_PATH;
};
export const filesRename: Guard = (g) => {
  const from = resolved(g, g.body.root, g.body.from);
  const to = resolved(g, g.body.root, g.body.to);
  return from && to ? g.files.rename(from, to) : BAD_PATH;
};
export const filesDelete: Guard = (g) => {
  const abs = resolved(g, g.body.root, g.body.path);
  return abs ? g.files.deletable(abs) : BAD_PATH;
};
export const folderBrowse: Guard = (g) => {
  const dir = text(g.query.path);
  return path.isAbsolute(dir) ? g.files.readable(dir) : 'send an absolute path inside a project or document folder';
};
export const generatedFile: Guard = (g) => {
  if (g.query.image !== undefined) return ONE_FILE;
  const owner = g.ctx.db.prepare("SELECT * FROM users WHERE role = 'owner' ORDER BY id LIMIT 1").get() as UserRow;
  const row = getGeneratedFile(g.ctx, owner, g.params.id ?? '');
  return row ? g.files.openable(row.path) : null;
};
export const generatedFileDelete: Guard = (g) => {
  const owner = g.ctx.db.prepare("SELECT * FROM users WHERE role = 'owner' ORDER BY id LIMIT 1").get() as UserRow;
  const row = getGeneratedFile(g.ctx, owner, g.params.id ?? '');
  return row ? g.files.deletable(row.path) : null;
};

/** Agents that act on Veneer itself; started by a default or a schedule, their access would run unattended. */
const PRIVILEGED_AGENTS = new Set(['platform-dev', 'skill-smith']);
export const noPrivilegedAgent: Guard = ({ body }) => {
  const agent = [body.defaultAgent, body.assistantSlug].map((v) => text(v).trim()).find((v) => PRIVILEGED_AGENTS.has(v));
  return agent ? `${agent} has elevated access to this Mac and cannot be chosen here` : null;
};
export const conversationFile: Guard = (g) => {
  const target = text(g.query.path);
  return path.isAbsolute(target) ? g.files.openable(target) : 'send the absolute path listed by the files route';
};
export const projectFolder: Guard = (g) => {
  if (g.body.rootDir === undefined || g.body.rootDir === null || g.body.rootDir === '') return null;
  const dir = text(g.body.rootDir);
  return path.isAbsolute(dir) ? g.files.folder(dir) : 'rootDir must be an absolute path';
};

const SHELL_IN_SKILL = /!\s*`|^\s*```+\s*!/m;
/** The header settings a skill may carry. Anything else (hooks, shell, commands, unusual YAML) is refused. */
const SKILL_HEADER_LINE = /^(?:name|description|license|metadata|version|compatibility|allowed-tools|argument-hint|when_to_use|model|disable-model-invocation|user-invocable)[ \t]*:(?:[ \t]|\r?$)/;

function skillText(text: string): string | null {
  if (SHELL_IN_SKILL.test(text)) return 'a skill may not run a shell command when it loads (the !`command` form)';
  const lines = text.replace(/^[\uFEFF\s]+/, '').split(/\r\n|\r|\n|\u0085|\u2028|\u2029/);
  if (!/^---/.test(lines[0]!)) return null;
  const end = lines.findIndex((line, i) => i > 0 && /^---[ \t]*$/.test(line));
  if (!/^---[ \t]*$/.test(lines[0]!) || end < 0) return 'text that starts with --- must be a complete skill header';
  let first = true;
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue;
    // Indented lines continue the setting above them, so they cannot add one of their own.
    if (!(SKILL_HEADER_LINE.test(line) || (!first && /^[ \t]/.test(line)))) return 'a skill header may only set name, description, license, metadata, version, model, allowed-tools and similar plain fields, never hooks or commands';
    first = false;
  }
  return null;
}
export const skillWrite: Guard = (g) => {
  for (const scope of [g.params.scope, g.body.toScope].map(text).filter(Boolean)) {
    const dir = scope.startsWith('project:') ? projectDir(g, scope.slice('project:'.length)) : null;
    const source = g.ctx.config.sourceDir ? realOf(g.ctx.config.sourceDir) : null;
    if (scope === 'source' || (dir && source && (realOf(dir) + path.sep).startsWith(source + path.sep))) return 'Veneer\'s own skills are part of its source';
  }
  if (/[\r\n\u0085\u2028\u2029]/.test(text(g.body.description))) return 'description must be one line';
  return skillText(text(g.body.raw)) ?? skillText(text(g.body.body)) ?? (SHELL_IN_SKILL.test(text(g.body.description)) ? 'a description may not hold a shell command' : null);
};
export const skillRead: Guard = () => null;
