import type { Request } from 'express';
import type { AppContext } from '../../context.js';
import type { FileAccess } from './fileAccess.js';

/**
 * The contract for James's owner gateway (/api/james/ui, docs/james-parity-phases-2-3.md).
 * Every route of the web app's API router appears exactly once, as an allowed
 * rule or a denied one with a reason. test/jamesUi.test.ts walks the real
 * router and fails on a route that is in neither list.
 */

export type UiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface GuardInput {
  ctx: AppContext;
  /** What James may read, write, rename and delete on disk. */
  files: FileAccess;
  /** Route parameters by the names used in `path`. */
  params: Record<string, string>;
  /** Query parameters. A guard may edit them in place. */
  query: Request['query'];
  /** The parsed JSON body, without nick_quote. A guard may edit it in place. */
  body: Record<string, unknown>;
}

/** Returns why the request is refused, or null to let it through. */
export type Guard = (input: GuardInput) => string | null | Promise<string | null>;

export interface UiRule {
  method: UiMethod;
  /** Exactly the path Express registers under /api, e.g. '/todos/:id' (router roots keep their trailing slash: '/todos/'). */
  path: string;
  area: string;
  /** One plain sentence for /ui/routes and /docs. */
  summary: string;
  /** Query parameters, as text. */
  query?: string;
  /** JSON body shape, as text, e.g. '{title: string, notes?: string}'. Omit nick_quote; it is added from `quote`. */
  body?: string;
  /** The change records Nick's consent (approvals, answers, sends, money, standing permissions): nick_quote is required. */
  quote?: boolean;
  /** Body text fields shown to people or bots as the author's words: prefixed so it stays marked as James's. */
  mark?: string | string[];
  guard?: Guard;
  /** Top-level array key in the response to page with ?limit=&offset= when the route itself returns everything. */
  page?: string;
  /** Rewrites the JSON response, e.g. to drop fields that can hold secrets. */
  transform?: (body: any, input: GuardInput) => unknown;
  /** The request or response can hold sensitive content: a replay returns only a receipt, never the stored response. */
  sensitive?: boolean;
  /** Answers here instead of running the app's route, when that route is too heavy to call from outside. */
  answer?: (input: GuardInput) => unknown;
  /** Raw bytes in the request body (uploads). */
  raw?: boolean;
}

export interface UiDenied {
  method: UiMethod;
  path: string;
  /** Why, in one plain sentence James can act on. */
  reason: string;
  /** What to use instead, when there is something. */
  instead?: string;
}

export interface UiRuleSet {
  allow: UiRule[];
  deny: UiDenied[];
}
