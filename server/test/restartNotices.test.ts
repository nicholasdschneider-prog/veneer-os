import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { surfacedRows } from '../src/coordination/botLane.js';
import { deliverRestartNotices } from '../src/ops/restartNotices.js';
// The real writer, so the file format cannot drift from the reader.
// @ts-expect-error plain .mjs script without types
import { writeNotice } from '../../scripts/restart-notices.mjs';

const migrations = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
const startedAt = '2026-12-22T14:56:37.000Z';
const at = '2026-12-22T14:59:14.000Z';
let db: Database.Database;
let dataDir: string;
let events: { chat: string; message: string }[];
let ctx: Parameters<typeof deliverRestartNotices>[0];
const write = (kind: string, id = 'job1', chat = 'chat-1') => writeNotice({ dataDir, id, chat, kind, startedAt, at });
const deliver = () => deliverRestartNotices(ctx, dataDir);
const left = () => fs.readdirSync(path.join(dataDir, 'run', 'restart-notices'));

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, migrations);
  db.prepare("INSERT INTO users(id,email,display_name,role) VALUES(1,'owner@example.com','Owner','owner')").run();
  db.prepare("INSERT INTO conversations(id,assistant_id,user_id,title,provider,native_session_id,channel) VALUES('chat-1',1,1,'Chat','claude','s1','web')").run();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-notices-'));
  events = [];
  const bus = new EventEmitter();
  bus.on('event', (chat: string, event: { message: string }) => events.push({ chat, message: event.message }));
  ctx = { db, manager: { bus } } as unknown as typeof ctx;
});
afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('restart notices', () => {
  it('does nothing when no restart has left a notice', () => {
    expect(deliver()).toBe(0);
  });

  it('posts the start, then the recovery with its times, each once', () => {
    write('starting');
    expect(deliver()).toBe(1);
    expect(deliver()).toBe(0);
    write('recovered');
    expect(deliver()).toBe(1);
    expect(events.map((e) => e.chat)).toEqual(['chat-1', 'chat-1']);
    expect(events[0]!.message).toMatch(/^Urgent from Veneer restart: Veneer is restarting now/);
    expect(events[1]!.message).toMatch(/9:56:37.AM ET.*9:59:14.AM ET \(2 min 37 sec\)/);
    expect(surfacedRows(db, 'chat-1')).toHaveLength(2);
    expect(left()).toEqual([]);
  });

  it('does not repeat a notice when the file outlives its chat row', () => {
    write('down');
    deliver();
    writeNotice({ dataDir, id: 'job1', chat: 'chat-1', kind: 'down', startedAt, at: '2026-12-22T15:01:00.000Z' });
    expect(deliver()).toBe(0);
    expect(events).toHaveLength(1);
    expect(left()).toEqual([]);
  });

  it('posts only the outcome when web was down for the earlier notices', () => {
    for (const kind of ['starting', 'down', 'recovered']) write(kind);
    write('starting', 'job2');
    expect(deliver()).toBe(2);
    expect(events.filter((e) => /restarting now/.test(e.message))).toHaveLength(1);
    expect(events.filter((e) => /confirmed healthy\. /.test(e.message))).toHaveLength(1);
    expect(left()).toEqual([]);
  });

  it('sets aside a damaged file and survives a missing chat without blocking others', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    write('starting');
    write('starting', 'job2', 'gone');
    fs.writeFileSync(path.join(dataDir, 'run', 'restart-notices', 'bad.starting.json'), '{');
    expect(deliver()).toBe(1);
    expect(left()).toEqual(['bad.starting.json.invalid']);
    warn.mockRestore();
  });
});
