import { BOT_RULES } from './rulesBots.js';
import { CORE_RULES } from './rulesCore.js';
import { WORKSPACE_RULES } from './rulesWorkspace.js';
import type { UiDenied, UiRule } from './types.js';

/** Every route of the web app's API, sorted into what James may use and what he may not. A route in neither list is refused. */
export const ruleKey = (method: string, path: string) => `${method} ${path}`;
const SETS = [CORE_RULES, BOT_RULES, WORKSPACE_RULES];

export const DENIED = new Map<string, UiDenied>(SETS.flatMap((s) => s.deny).map((d) => [ruleKey(d.method, d.path), d]));
/** Denial wins if a route was ever listed twice. */
export const ALLOWED = new Map<string, UiRule>(SETS.flatMap((s) => s.allow).filter((r) => !DENIED.has(ruleKey(r.method, r.path))).map((r) => [ruleKey(r.method, r.path), r]));
