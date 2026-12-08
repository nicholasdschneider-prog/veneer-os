import { describe, expect, it } from 'vitest';
import { REVEAL_SECRET_DESCRIPTION, revealSecretResult } from '../src/mcp/revealSecretOutcome.js';

const target = { name: 'GMAIL_PASSWORD', project: 'main', config: 'prd' };

describe('reveal_secret result', () => {
  it('reports shown only when the user revealed the value', () => {
    expect(revealSecretResult({ status: 'answered', answer: 'shown' }, target)).toMatchObject({
      status: 'shown',
      name: 'GMAIL_PASSWORD',
      project: 'main',
      config: 'prd',
    });
  });

  it('reports a Dismiss press as dismissed', () => {
    expect(revealSecretResult({ status: 'answered', answer: 'dismissed' }, target).status).toBe('dismissed');
    expect(revealSecretResult({ status: 'dismissed' }, target).status).toBe('dismissed');
  });

  it('reports timeout, expiry and a vanished request as timed_out, not dismissed', () => {
    for (const status of ['timeout', 'expired', 'gone'] as const) {
      expect(revealSecretResult({ status }, target).status).toBe('timed_out');
    }
  });

  it('tells the agent to end its turn briefly and never carries a value', () => {
    const result = revealSecretResult({ status: 'answered', answer: 'shown' }, { name: 'X' });
    expect(result.note).toMatch(/at most one short line/);
    expect(Object.keys(result).sort()).toEqual(['config', 'name', 'note', 'project', 'status']);
    expect(result.project).toBeNull();
  });

  it('describes the wait truthfully and asks for the call to come last', () => {
    expect(REVEAL_SECRET_DESCRIPTION).toMatch(/stays on screen and usable/);
    expect(REVEAL_SECRET_DESCRIPTION).toMatch(/LAST thing in your turn/);
    expect(REVEAL_SECRET_DESCRIPTION).not.toMatch(/Blocks until/);
  });
});
