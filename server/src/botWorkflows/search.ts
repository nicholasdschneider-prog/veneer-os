import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import type { AppContext } from '../context.js';
import type { UserRow, ConversationRow } from '../db/db.js';
import {
  businessScopeSql,
  businessAgentSql,
  canViewConversation,
} from '../conversations/access.js';
import { sanitizeMemoryText } from '../memory/capture.js';
import { queueNotification } from './notifications.js';
import { originalNativeId } from '../runtime/providerSwitch.js';

export function indexDocument(
  ctx: AppContext,
  id: string,
  c: string,
  kind: string,
  body: string,
  at: string,
  href: string,
) {
  const clean = sanitizeMemoryText(body).slice(0, 100000);
  // Empty documents still record progress, avoiding a permanently dirty row.
  ctx.db
    .prepare(
      `INSERT INTO bot_search_documents(id,conversation_id,kind,body,at,href) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,at=excluded.at,href=excluded.href
       WHERE body IS NOT excluded.body OR at IS NOT excluded.at OR href IS NOT excluded.href`,
    )
    .run(id, c, kind, clean, at, href);
}
/** Writes per transaction, so a large backfill never holds the write lock for long. */
const INDEX_BATCH = 8;

/**
 * Index what is new in a chat. The write lock and the runner's event loop are
 * shared with every bot and every open page, so an active chat must cost its new
 * messages, never its whole history. A document id ignores history namespaces: a
 * session change renames frozen turn ids, but it is still the same message.
 */
export async function indexConversation(ctx: AppContext, c: Pick<ConversationRow, 'id' | 'last_active_at'>) {
  const progress = ctx.db.prepare('SELECT indexed_activity_at FROM bot_search_progress WHERE conversation_id=?')
    .get(c.id) as { indexed_activity_at: string } | undefined;
  const events = await ctx.manager.searchableEvents(c.id, progress?.indexed_activity_at ?? null);
  const writeBatch = ctx.db.transaction((batch: typeof events) => {
    for (const e of batch) {
      if (e.type !== 'turn_started' && e.type !== 'text_final') continue;
      const role = e.type === 'text_final' ? 'assistant' : 'user';
      const text = e.type === 'text_final' ? e.markdown : (e.text ?? '');
      const anchor = JSON.stringify({ turn: e.turnId, role, at: e.at });
      const id = crypto
        .createHash('sha256')
        .update(c.id + JSON.stringify({ turn: originalNativeId(e.turnId), role, at: e.at }) + text)
        .digest('hex');
      indexDocument(
        ctx,
        id,
        c.id,
        role,
        text,
        e.at,
        `#/chat/${encodeURIComponent(c.id)}?message=${encodeURIComponent('search:' + anchor)}`,
      );
      if (e.type === 'text_final')
        queueNotification(
          ctx,
          c.id,
          `turn:${c.id}:${originalNativeId(e.turnId)}`,
          'completed',
          `#/chat/${c.id}`,
          e.at,
        );
    }
  });
  for (let i = 0; i < events.length; i += INDEX_BATCH) {
    writeBatch(events.slice(i, i + INDEX_BATCH));
    await new Promise((resolve) => setImmediate(resolve));
  }
  // Last, so an interrupted pass is simply read again.
  ctx.db
    .prepare(
      'INSERT INTO bot_search_progress(conversation_id,indexed_activity_at) VALUES(?,?) ON CONFLICT(conversation_id) DO UPDATE SET indexed_activity_at=excluded.indexed_activity_at',
    )
    .run(c.id, c.last_active_at);
}
/** Runs every 5 seconds. It must stay answerable from idx_conversations_activity alone. */
export const SEARCH_DUE_SQL = 'SELECT c.id,c.last_active_at FROM conversations c LEFT JOIN bot_search_progress p ON p.conversation_id=c.id WHERE p.conversation_id IS NULL OR p.indexed_activity_at<c.last_active_at ORDER BY c.last_active_at DESC LIMIT 4';
export async function tickSearch(ctx: AppContext) {
  for (const c of ctx.db
    .prepare(
      SEARCH_DUE_SQL,
    )
    .all() as Pick<ConversationRow, 'id' | 'last_active_at'>[]) {
    try {
      await indexConversation(ctx, c);
    } catch {
      /* Leave progress untouched and retry next sweep. */
    }
  }
  // Upserts are restricted to changed rows. Never index raw proposal metadata or tool payloads.
  for (const d of ctx.db
    .prepare(
      `SELECT d.* FROM bot_decisions d LEFT JOIN bot_search_documents s ON s.id='decision:'||d.id WHERE s.id IS NULL OR s.at<d.updated_at ORDER BY d.updated_at,d.id LIMIT 32`,
    )
    .all() as {
    id: string;
    conversation_id: string;
    proposal_json: string;
    answer_json: string | null;
    result_json: string | null;
    updated_at: string;
  }[]) {
    const p = JSON.parse(d.proposal_json) as Record<string, unknown>;
    const body = [
      p.question,
      p.recommendation,
      p.blocked_action,
      d.answer_json ? JSON.parse(d.answer_json).text : '',
      d.result_json ? JSON.parse(d.result_json).evidence : '',
    ]
      .filter((v) => typeof v === 'string')
      .join('\n');
    await new Promise<void>(resolve => setImmediate(resolve));
    indexDocument(
      ctx,
      `decision:${d.id}`,
      d.conversation_id,
      'decision',
      body,
      d.updated_at,
      `#/bots/${d.id}`,
    );
  }
  for (const m of ctx.db
    .prepare(
      `SELECT m.*,h.lead_conversation_id FROM huddle_messages m JOIN huddles h ON h.id=m.huddle_id LEFT JOIN bot_search_documents s ON s.id='huddle:'||m.id WHERE s.id IS NULL ORDER BY m.created_at,m.id LIMIT 32`,
    )
    .all() as {
    id: string;
    huddle_id: string;
    lead_conversation_id: string;
    body: string;
    created_at: string;
    seq: number;
  }[]) {
    await new Promise<void>(resolve => setImmediate(resolve));
    indexDocument(
      ctx,
      `huddle:${m.id}`,
      m.lead_conversation_id,
      'huddle',
      m.body,
      m.created_at,
      `#/huddles/${m.huddle_id}?message=${m.id}`,
    );
  }
}
/**
 * Most FTS candidates a single search ranks before access checks. Broad terms
 * match hundreds of thousands of documents; joining all of them blocked the web
 * process for minutes on 2026-12-08, so ranking stays bounded.
 */
export const SEARCH_CANDIDATE_CAP = 1500;
/** FTS prefix tokens shorter than this match most of the index and are dropped. */
export const SEARCH_MIN_TOKEN = 3;
const PAGE = 30;

/** Narrows a search to one project, or to one chat in it. */
export interface SearchFilter { projectId: string; conversationId?: string }
/**
 * Ranking keeps only the best candidates, so a filter has to apply before that
 * cut. The unary plus stops SQLite from running one text match per chat message.
 */
function rankingSql(filter?: SearchFilter): string {
  const inside = !filter ? '' : ` AND +rowid IN (SELECT s.rowid FROM conversations c JOIN bot_search_documents s ON s.conversation_id=c.id WHERE c.project_id=?${filter.conversationId ? ' AND c.id=?' : ''})`;
  return `SELECT rowid AS rid FROM bot_search_fts WHERE bot_search_fts MATCH ?${inside} ORDER BY rank, rowid DESC LIMIT ?`;
}
const rankingParams = (match: string, filter?: SearchFilter) => [match, ...(filter ? [filter.projectId, ...(filter.conversationId ? [filter.conversationId] : [])] : []), SEARCH_CANDIDATE_CAP];

/**
 * Runs on the web process's only thread, so every step must stay cheap:
 * 1. rank candidate rowids from the FTS index alone (no document bodies read);
 * 2. apply access scope to at most SEARCH_CANDIDATE_CAP candidates, rowids only;
 * 3. read bodies and titles for the one page actually returned.
 */
export function searchWork(
  ctx: AppContext,
  user: UserRow,
  query: string,
  offset = 0,
  source?: string,
  ranked?: number[],
  filter?: SearchFilter,
) {
  const words = (query.match(/[\p{L}\p{N}_]+/gu) ?? [])
    .filter((t) => [...t].length >= SEARCH_MIN_TOKEN)
    .slice(0, 12);
  if (!words.length) return { results: [], hasMore: false, indexing: 0, truncated: false };
  const match = words
    .map((t) => '"' + t.replaceAll('"', '""') + '"*')
    .join(' AND ');
  const agentHuddle = source
    ? ` AND (s.kind<>'huddle' OR EXISTS(SELECT 1 FROM huddle_messages hm JOIN huddle_members mem ON mem.huddle_id=hm.huddle_id WHERE 'huddle:'||hm.id=s.id AND mem.conversation_id='${source.replaceAll("'", "''")}'))`
    : '';
  const scope = `(c.visibility='team' OR c.user_id=${user.id}) AND ${businessScopeSql(user)} AND ${businessAgentSql(ctx.db, source)}`;
  const inFilter = filter ? ` AND c.project_id=?${filter.conversationId ? ' AND c.id=?' : ''}` : '';
  // Ties break on newest rowid, so paging is stable.
  const candidates = ranked ?? (
    ctx.db
      .prepare(rankingSql(filter))
      .all(...rankingParams(match, filter)) as { rid: number }[]
  ).map((r) => r.rid);
  const truncated = candidates.length >= SEARCH_CANDIDATE_CAP;
  if (!candidates.length) return { results: [], hasMore: false, indexing: indexingCount(ctx, scope), truncated };
  // json_each keeps candidate rank order in its key; only rowids leave this step.
  const page = (
    ctx.db
      .prepare(
        `SELECT s.rowid AS rid FROM json_each(?) j JOIN bot_search_documents s ON s.rowid=j.value JOIN conversations c ON c.id=s.conversation_id WHERE ${scope}${agentHuddle}${inFilter} ORDER BY j.key LIMIT ? OFFSET ?`,
      )
      .all(JSON.stringify(candidates), ...(filter ? [filter.projectId, ...(filter.conversationId ? [filter.conversationId] : [])] : []), PAGE + 1, offset) as { rid: number }[]
  ).map((r) => r.rid);
  const shown = page.slice(0, PAGE);
  const rows = shown.length
    ? (ctx.db
        .prepare(
          `SELECT s.id,s.kind,s.body,s.at,s.href,c.id AS conversation_id,c.title FROM json_each(?) j JOIN bot_search_documents s ON s.rowid=j.value JOIN conversations c ON c.id=s.conversation_id ORDER BY j.key`,
        )
        .all(JSON.stringify(shown)) as {
        id: string;
        kind: string;
        body: string;
        at: string;
        href: string;
        conversation_id: string;
        title: string;
      }[])
    : [];
  const results = rows.map(({ body, ...r }) => {
    const start = Math.max(
      0,
      body.toLowerCase().indexOf(words[0]!.toLowerCase()) - 90,
    );
    return {
      ...r,
      excerpt:
        (start ? '…' : '') +
        body.slice(start, start + 320) +
        (start + 320 < body.length ? '…' : ''),
    };
  });
  return { results, hasMore: page.length > PAGE, indexing: indexingCount(ctx, scope), truncated };
}

function indexingCount(ctx: AppContext, scope: string) {
  return (
    ctx.db
      .prepare(
        `SELECT count(*) AS n FROM conversations c LEFT JOIN bot_search_progress p ON p.conversation_id=c.id WHERE ${scope} AND (p.conversation_id IS NULL OR p.indexed_activity_at<c.last_active_at)`,
      )
      .get() as { n: number }
  ).n;
}

/** One CPU-heavy FTS ranking per database; no document bodies or authority cross the worker. */
const rankingQueues = new WeakMap<object, Promise<unknown>>();
const rankingDepth = new WeakMap<object, number>();
export async function searchWorkCooperative(ctx: AppContext, user: UserRow, query: string, offset=0, source?: string, filter?: SearchFilter) {
  const depth=rankingDepth.get(ctx.db) ?? 0;
  if(depth>=8) throw new Error('Search capacity reached; try again later');
  rankingDepth.set(ctx.db,depth+1);
  const previous = rankingQueues.get(ctx.db) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    const words = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).filter(t => [...t].length >= SEARCH_MIN_TOKEN).slice(0,12);
    if (!words.length) return searchWork(ctx,user,query,offset,source,[],filter);
    const match = words.map(t => '"'+t.replaceAll('"','""')+'"*').join(' AND ');
    // In-memory fixture databases keep the synchronous contract; production always uses a file.
    if (!ctx.db.name || ctx.db.name === ':memory:') {
      await new Promise<void>(resolve => setImmediate(resolve));
      return searchWork(ctx,user,query,offset,source,undefined,filter);
    }
    const candidates = await new Promise<number[]>((resolve,reject) => {
      const worker = new Worker(`
        const {parentPort,workerData}=require('node:worker_threads');
        const Database=require(workerData.module);
        const db=new Database(workerData.file,{readonly:true,fileMustExist:true});
        try { parentPort.postMessage(db.prepare(workerData.sql).all(...workerData.params).map(r=>r.rid)); }
        finally { db.close(); }
      `,{eval:true,workerData:{module:createRequire(import.meta.url).resolve('better-sqlite3'),file:ctx.db.name,sql:rankingSql(filter),params:rankingParams(match,filter)}});
      const deadline=setTimeout(()=>{void worker.terminate().then(()=>reject(new Error('Search ranking deadline exceeded')),reject);},30000);
      let received=false;
      worker.once('message',value=>{received=true;clearTimeout(deadline);resolve(value);});
      worker.once('error',error=>{clearTimeout(deadline);reject(error);});
      worker.once('exit',code=>{clearTimeout(deadline);if(code!==0 || !received)reject(new Error('Search ranking unavailable'));});
    });
    // All scope, membership and body reads remain fresh on the owning connection.
    return searchWork(ctx,user,query,offset,source,candidates,filter);
  });
  rankingQueues.set(ctx.db,task);
  try { return await task; } finally { rankingDepth.set(ctx.db,(rankingDepth.get(ctx.db) ?? 1)-1); if(rankingQueues.get(ctx.db)===task)rankingQueues.delete(ctx.db); }
}
