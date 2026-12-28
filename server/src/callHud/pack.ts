import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { HudCard, HudPack, HudPackStatus } from './contract.js';
import { notesChatId } from './finishChat.js';
import { SOURCE_RULE, sourceBlock, type HudModel } from './model.js';
import { guardCards, mergeCards, type GuardResult, type SourceDoc } from './packGuard.js';
import { collectTopics, contactRow, focusScore, focusWords, projectPlace, type Topic } from './sources.js';

/** Card packs: built ahead of the call, in the background, one at a time. */

/** Raise when the prompt or the guard changes, so stored packs are rebuilt. */
const VERSION = 1;
/** Large enough that a normal research folder is read whole, so a replaced figure is seen next to its replacement. */
const BATCH_CHARS = 80_000;
const PARALLEL = 10;
const MAX_CARDS = 250;
const CACHE_DAYS = 30;

const SYSTEM = `You prepare cue cards that a business owner sees while on a phone call. From the sources, list the subjects someone might bring up on such a call: products, sourcing projects, deals, vendors and accounts. Skip internal software work, bot housekeeping, logs, tests and individual customer orders. If nothing qualifies, return no cards.
${SOURCE_RULE}
For each card:
- title: the plain everyday name of the subject, in 2 to 5 words. No codes or dates.
- aliases: 3 to 10 short phrases a person would actually say for it, such as "sweeper", "central vac", "spice rack". Include the simple noun. Do not list words that fit almost any subject, such as "price", "order", "supplier" or "sample".
- facts: up to 12, the most useful first: target cost, supplier prices with minimum order, key specs, decisions made and questions still open. Use kinds target_cost, quote (a price from a supplier), spec, decision, open_question.
  - label: a short plain name with no number unless the quote has it, such as "Target all-in cost". Give the same thing the same label everywhere, and different things different labels.
  - value: the answer in a few words. Keep every figure exactly as the source writes it. Do not calculate, round, convert or combine figures.
  - quote: the exact words from ONE source, copied character for character including any markdown or table marks, at most 300 characters. It must contain every number used in label and value, and a model code such as W3011 counts as a number: either start the quote at the heading or table cell that names the model, or leave the code out of the label.
  - source: that source's id.
- links: supplier or product web links that appear in the sources, copied exactly. Usually none.
When a source says a figure was replaced, give only the current one. When two sources simply disagree, give both. Leave a fact out rather than guess.`;
const text = { type: 'string' };
const object = (properties: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const array = (items: unknown) => ({ type: 'array', items });
const SCHEMA = object({ cards: array(object({
  title: text, aliases: array(text),
  facts: array(object({ kind: { type: 'string', enum: ['target_cost', 'quote', 'spec', 'decision', 'open_question'] }, label: text, value: text, quote: text, source: text })),
  links: array(object({ label: text, href: text })),
})) });

/** Ask for the cards in one batch of sources and keep only what the guard can confirm. */
export async function extractCards(model: HudModel, title: string, docs: readonly SourceDoc[]): Promise<GuardResult & { costUsd: number }> {
  const sources = new Map(docs.map((d, i) => [`S${i + 1}`, d]));
  const { data, costUsd } = await model.json({ name: 'cue_cards', system: SYSTEM, schema: SCHEMA, maxTokens: 16_000, timeoutMs: 120_000,
    user: `Subject area: ${title.replace(/[<>\n]/g, ' ')}\n\n${[...sources].map(([id, s]) => sourceBlock(id, s.label, s.date, s.text)).join('\n\n')}` });
  return { ...guardCards(data, sources), costUsd };
}
export function batches(docs: readonly SourceDoc[]): SourceDoc[][] {
  const out: SourceDoc[][] = [];
  let size = Infinity;
  for (const doc of docs) {
    if (size + doc.text.length > BATCH_CHARS) { out.push([]); size = 0; }
    out.at(-1)!.push(doc); size += doc.text.length;
  }
  return out;
}

export interface BuildReport { topics: number; batches: number; reused: number; failed: number; kept: number; dropped: GuardResult['dropped']; costUsd: number; ms: number }
export interface PackDeps { db: Database.Database; dataDir: string; model: HudModel; log?: (message: string) => void }

export class PackService {
  private readonly running = new Map<string, Promise<void>>();
  private readonly errors = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();
  private readonly cacheDir: string;
  constructor(private readonly deps: PackDeps) { this.cacheDir = path.join(deps.dataDir, 'call-hud', 'batches'); }

  /** Finished batches by content, kept across restarts, so a busy workspace pays only for what changed. */
  private async cached(key: string): Promise<HudCard[] | null> {
    try {
      const file = path.join(this.cacheDir, `${key}.json`);
      const cards = JSON.parse(await fs.promises.readFile(file, 'utf8')) as HudCard[];
      await fs.promises.utimes(file, new Date(), new Date());
      return cards;
    } catch { return null; }
  }
  private async remember(key: string, cards: HudCard[]): Promise<void> {
    const file = path.join(this.cacheDir, `${key}.json`);
    try {
      await fs.promises.mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(cards), { mode: 0o600 });
      await fs.promises.rename(`${file}.tmp`, file);
    } catch { /* The next build asks again. */ }
  }
  private async prune(): Promise<void> {
    for (const name of await fs.promises.readdir(this.cacheDir).catch(() => [])) {
      const file = path.join(this.cacheDir, name);
      const stat = await fs.promises.stat(file).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > CACHE_DAYS * 86_400_000) await fs.promises.rm(file, { force: true });
    }
  }

  /** The pack for this contact, or null. */
  read(projectId: string, contactId: string | null): HudPack | null {
    const row = this.deps.db.prepare('SELECT cards_json,built_ms FROM hud_packs WHERE project_id=? AND contact_id=?').get(projectId, contactId ?? '') as { cards_json: string; built_ms: number } | undefined;
    return row ? { projectId, contactId, builtMs: row.built_ms, cards: JSON.parse(row.cards_json) as HudCard[] } : null;
  }
  /** Cards to search: the contact's own pack, or the workspace's until that exists. */
  cards(projectId: string, contactId: string | null): HudCard[] {
    return (this.read(projectId, contactId) ?? (contactId ? this.read(projectId, null) : null))?.cards ?? [];
  }
  status(projectId: string, contactId: string | null): HudPackStatus {
    const key = `${projectId}|${contactId ?? ''}`;
    const pack = this.read(projectId, contactId);
    const error = this.errors.get(key) ?? null;
    return { status: this.running.has(key) ? 'building' : error ? 'failed' : pack ? 'ready' : 'none', pack, error };
  }
  /** Queue a rebuild. An unchanged workspace costs a file listing and no model call. */
  refresh(projectId: string, contactId: string | null, userId: number): Promise<void> {
    const key = `${projectId}|${contactId ?? ''}`;
    const current = this.running.get(key);
    if (current) return current;
    this.errors.delete(key);
    const task = this.queue.then(async () => {
      try { await this.build(projectId, contactId, userId); }
      catch (error) {
        this.errors.set(key, 'The cards could not be prepared. The last set is kept.');
        this.deps.log?.(`[call-hud] card pack failed: ${(error as Error).message}`);
      } finally { this.running.delete(key); }
    });
    this.running.set(key, task);
    this.queue = task;
    return task;
  }

  async build(projectId: string, contactId: string | null, userId: number): Promise<BuildReport | null> {
    const { db, dataDir, model } = this.deps;
    const started = Date.now();
    const place = projectPlace(db, dataDir, projectId);
    const contact = contactId ? contactRow(db, contactId) : undefined;
    if (!place || (contactId && contact?.project_id !== projectId)) throw new Error('Unknown workspace or contact');
    const topics = await collectTopics(db, place, userId, notesChatId(projectId), contact ?? null);
    const focus = focusWords(contact ?? null);
    const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
    const fingerprint = hash(JSON.stringify([VERSION, model.id(), [...focus], topics.map((t) => [t.key, t.stamp])]));
    const stored = db.prepare('SELECT fingerprint FROM hud_packs WHERE project_id=? AND contact_id=?').get(projectId, contactId ?? '') as { fingerprint: string } | undefined;
    if (stored?.fingerprint === fingerprint) return null;

    const report: BuildReport = { topics: topics.length, batches: 0, reused: 0, failed: 0, kept: 0, dropped: [], costUsd: 0, ms: 0 };
    const results: HudCard[][] = topics.map(() => []);
    const waiting = topics.map((topic, index) => ({ topic, index }));
    const worker = async () => {
      for (let next = waiting.shift(); next; next = waiting.shift()) results[next.index] = await this.topicCards(next.topic, report, hash);
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    if (report.failed && report.failed === report.batches) throw new Error(`all ${report.failed} card batches failed`);
    const score = (c: HudCard) => focusScore([c.title, ...c.aliases, ...c.facts.flatMap((f) => [f.quote, f.source.label])].join(' '), focus);
    const cards = mergeCards(results.flat()).map((card, i) => ({ card, i, s: score(card) })).sort((a, b) => b.s - a.s || a.i - b.i).slice(0, MAX_CARDS).map((x) => x.card);
    // The contact or project can be deleted while the model works.
    if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId) || (contactId && !contactRow(db, contactId))) return null;
    // A partial build is kept but never counts as current, so the next refresh retries what failed.
    db.prepare('INSERT INTO hud_packs(project_id,contact_id,fingerprint,cards_json,built_ms) VALUES(?,?,?,?,?) ON CONFLICT(project_id,contact_id) DO UPDATE SET fingerprint=excluded.fingerprint,cards_json=excluded.cards_json,built_ms=excluded.built_ms')
      .run(projectId, contactId ?? '', report.failed ? `partial:${fingerprint}` : fingerprint, JSON.stringify(cards), Date.now());
    await this.prune();
    report.ms = Date.now() - started;
    this.deps.log?.(`[call-hud] ${cards.length} cards from ${report.batches} batches (${report.reused} reused, ${report.failed} failed, ${report.dropped.length} facts dropped) in ${Math.round(report.ms / 1000)} s`);
    return report;
  }

  private async topicCards(topic: Topic, report: BuildReport, hash: (v: string) => string): Promise<HudCard[]> {
    const cards: HudCard[] = [];
    for (const batch of batches(await topic.read())) {
      report.batches += 1;
      const key = hash(JSON.stringify([VERSION, this.deps.model.id(), topic.title, batch]));
      const known = await this.cached(key);
      if (known) { report.reused += 1; cards.push(...known); continue; }
      try {
        const result = await extractCards(this.deps.model, topic.title, batch);
        report.costUsd += result.costUsd; report.kept += result.kept; report.dropped.push(...result.dropped);
        await this.remember(key, result.cards);
        cards.push(...result.cards);
      } catch (error) {
        report.failed += 1;
        this.deps.log?.(`[call-hud] one card batch failed: ${(error as Error).message}`);
      }
    }
    return cards;
  }

  /** Remove everything that came from one deleted source. */
  forget(projectId: string, ref: string): void {
    const clean = (cards: HudCard[]) => cards.map((c) => ({ ...c, facts: c.facts.filter((f) => f.source.ref !== ref) })).filter((c) => c.facts.length || c.links.length);
    // The cached text is JSON, so look for the reference as JSON writes it.
    const written = JSON.stringify(ref);
    for (const name of fs.existsSync(this.cacheDir) ? fs.readdirSync(this.cacheDir) : []) {
      const file = path.join(this.cacheDir, name);
      if (fs.readFileSync(file, 'utf8').includes(written)) fs.rmSync(file, { force: true });
    }
    const rows = this.deps.db.prepare('SELECT contact_id,cards_json FROM hud_packs WHERE project_id=?').all(projectId) as { contact_id: string; cards_json: string }[];
    for (const row of rows) {
      const cards = JSON.parse(row.cards_json) as HudCard[];
      if (cards.some((c) => c.facts.some((f) => f.source.ref === ref)))
        this.deps.db.prepare("UPDATE hud_packs SET cards_json=?,fingerprint='source-removed' WHERE project_id=? AND contact_id=?").run(JSON.stringify(clean(cards)), projectId, row.contact_id);
    }
  }
}
