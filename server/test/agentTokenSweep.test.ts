import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { resolveAgentTokenContext, sweepExpiredAgentTokens } from '../src/runtime/agentTokens.js';

describe('agent token expiry sweep', () => {
  it('refuses expired tokens on lookup and deletes them at most once per ten minutes', () => {
    const db = new Database(':memory:');
    migrate(db, fileURLToPath(new URL('../src/db/migrations', import.meta.url)));
    db.prepare("INSERT INTO agent_tokens(token,email,expires_at) VALUES('old','a@example.test',1),('live','a@example.test',?)").run(Date.now() + 3_600_000);
    // The first lookup on a connection sweeps; the expired token is refused either way.
    expect(resolveAgentTokenContext(db, 'old')).toBeNull();
    expect(resolveAgentTokenContext(db, 'live')?.email).toBe('a@example.test');
    expect(db.prepare("SELECT count(*) AS n FROM agent_tokens WHERE token='old'").get()).toEqual({ n: 0 });
    db.prepare("INSERT INTO agent_tokens(token,email,expires_at) VALUES('old2','a@example.test',1)").run();
    // Within ten minutes: no write per request, still refused.
    expect(resolveAgentTokenContext(db, 'old2')).toBeNull();
    expect(db.prepare("SELECT count(*) AS n FROM agent_tokens WHERE token='old2'").get()).toEqual({ n: 1 });
    expect(sweepExpiredAgentTokens(db, Date.now() + 11 * 60_000)).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM agent_tokens WHERE token='old2'").get()).toEqual({ n: 0 });
  });
});
